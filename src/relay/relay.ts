import pg from 'pg';
import { chaos } from '../chaos/flags.js';
import { fairShare, holdsPartitionLock, MEMBER_LOCK_NS, PARTITION_COUNT, PARTITION_LOCK_NS } from './partitions.js';
import type { OutboxRow, Publisher } from './publisher.js';

// One outbox relay (outbox-design.md §3, §4). Several run at once. Each:
//   - holds ONE dedicated Postgres session for its whole life, which carries:
//       its membership lock, its partition locks, LISTEN, every read and every mark
//   - owns a fair share of the 12 partitions via advisory locks
//   - publishes each owned partition's unsent rows in id order and marks them
//     sent on that same session, guarded by "I still hold this partition's lock"
//
// The single session is the whole safety story: if it dies, the locks die
// with it, and so does the ability to mark anything sent. There is no state
// where this relay has lost a partition but can still mark its rows.

export interface RelayHooks {
  // Test and chaos seam: runs after a batch is published, before it's marked.
  // Inert unless a caller passes it (outbox-design.md F14).
  afterPublish?: (partition: number, rows: OutboxRow[], sessionPid: number) => Promise<void>;
}

export interface RelayOptions {
  relayId: string;
  databaseUrl: string;
  publisher: Publisher;
  batchSize?: number; // rows per partition per round
  pollMs?: number; // max sleep when idle; the NOTIFY fallback (F10)
  rebalanceMs?: number;
  hooks?: RelayHooks;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export interface RelayStats {
  published: number;
  marked: number;
  fenced: number; // batches published but not marked because ownership was lost
  publishFailures: number;
  sessionResets: number;
}

const jsonLog =
  (relayId: string) =>
  (event: string, fields: Record<string, unknown> = {}): void => {
    console.log(JSON.stringify({ t: new Date().toISOString(), relay: relayId, event, ...fields }));
  };

// Exponential backoff with full jitter, capped: spreads retries out so relays
// don't hammer a recovering Postgres or Redpanda in lockstep.
// https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/
function backoffMs(attempt: number, baseMs = 100, capMs = 5_000): number {
  return Math.random() * Math.min(capMs, baseMs * 2 ** attempt);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class Relay {
  readonly owned = new Set<number>();
  readonly stats: RelayStats = { published: 0, marked: 0, fenced: 0, publishFailures: 0, sessionResets: 0 };

  private session: pg.Client | null = null;
  private sessionPid = 0;
  private stopping = false;
  private loopDone: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private lastRebalance = 0;
  private publishAttempt = 0;
  private batchesPublished = 0;

  private readonly batchSize: number;
  private readonly pollMs: number;
  private readonly rebalanceMs: number;
  private readonly log: (event: string, fields?: Record<string, unknown>) => void;

  constructor(private readonly opts: RelayOptions) {
    this.batchSize = opts.batchSize ?? 100;
    this.pollMs = opts.pollMs ?? 1_000;
    this.rebalanceMs = opts.rebalanceMs ?? 1_000;
    this.log = opts.log ?? jsonLog(opts.relayId);
  }

  // Returns at once; the relay runs in the background until stop().
  start(): Promise<void> {
    this.loopDone = this.run();
    return Promise.resolve();
  }

  private async run(): Promise<void> {
    if (!(await this.connectPublisher())) return;
    await this.loop();
  }

  // Connect to Kafka first, retrying until it works, and only then join the
  // relays. A relay that can't publish must not hold partitions, or it would
  // stall them while a healthy relay could serve them. The client's own retries
  // give up after a few attempts; a relay started during a Redpanda restart
  // must wait it out instead of crashing (F9).
  private async connectPublisher(): Promise<boolean> {
    for (let attempt = 0; !this.stopping; attempt++) {
      try {
        await this.opts.publisher.connect();
        this.log('publisher_connected');
        return true;
      } catch (err) {
        const wait = backoffMs(attempt, 500, 10_000);
        this.log('publisher_connect_failed', { error: (err as Error).message, retryInMs: Math.round(wait) });
        await this.sleepUnlessStopped(wait);
      }
    }
    return false;
  }

  private sleepUnlessStopped(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.wake = () => {
        this.wake = null;
        done();
      };
    });
  }

  // Graceful stop: finish the current batch, release everything, leave.
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.loopDone;
    await this.dropSession({ graceful: true });
    try {
      await this.opts.publisher.disconnect();
    } catch {
      // never connected, or already gone
    }
  }

  // ---- main loop -----------------------------------------------------------

  private async loop(): Promise<void> {
    let sessionAttempt = 0;
    while (!this.stopping) {
      try {
        if (!this.session) await this.openSession();
        sessionAttempt = 0;

        if (Date.now() - this.lastRebalance >= this.rebalanceMs) await this.rebalance();

        let didWork = false;
        // Ascending partition order, a fresh copy because rebalance can change the set.
        for (const p of [...this.owned].sort((a, b) => a - b)) {
          if (this.stopping) break;
          if (await this.processPartition(p)) didWork = true;
        }
        if (!didWork && !this.stopping) await this.waitForWork();
      } catch (err) {
        // Any Postgres error lands here: connection lost, session terminated,
        // idle timeout. Locks and LISTEN died with the session, so drop all
        // local ownership too and rejoin from scratch.
        this.stats.sessionResets++;
        this.log('session_lost', { error: (err as Error).message, owned: [...this.owned] });
        await this.dropSession({ graceful: false });
        await sleep(backoffMs(sessionAttempt++));
      }
    }
  }

  private async openSession(): Promise<void> {
    const client = new pg.Client({ connectionString: this.opts.databaseUrl, application_name: `relay:${this.opts.relayId}` });
    // Without a listener, an error on an idle client (Postgres restarted,
    // session terminated) is an unhandled 'error' event that crashes Node.
    // The next query on the dead client throws, and the loop recovers.
    client.on('error', (err) => this.log('session_error', { error: err.message }));
    client.on('notification', () => this.wake?.());
    await client.connect();

    const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
    this.sessionPid = rows[0]!.pid;
    // Membership = holding this lock (key = own backend pid, unique among live
    // sessions). Live relays are counted from pg_locks, so a dead or frozen
    // relay drops out the moment Postgres ends its session: no heartbeat
    // timeout to wait for (decision 0007).
    await client.query(`SELECT pg_advisory_lock($1, $2)`, [MEMBER_LOCK_NS, this.sessionPid]);
    // chaos.noListen (F10 scenario only): rely on polling alone.
    if (!chaos.noListen) await client.query(`LISTEN outbox`);
    // Informational only (dashboards, debugging): who is up and since when.
    await client.query(
      `INSERT INTO relay_members (relay_id) VALUES ($1)
       ON CONFLICT (relay_id) DO UPDATE SET heartbeat_at = now()`,
      [this.opts.relayId],
    );
    this.session = client;
    this.lastRebalance = 0; // rebalance right away
    this.log('session_open', { pid: this.sessionPid });
  }

  private async dropSession({ graceful }: { graceful: boolean }): Promise<void> {
    const client = this.session;
    this.session = null;
    this.owned.clear();
    if (!client) return;
    if (graceful) {
      try {
        await client.query(`DELETE FROM relay_members WHERE relay_id = $1`, [this.opts.relayId]);
        await client.query(`SELECT pg_advisory_unlock_all()`);
      } catch {
        // Session already gone: Postgres freed the locks itself.
      }
    }
    try {
      await client.end();
    } catch {
      // ignore: we're discarding this client either way
    }
  }

  // Sleeps up to pollMs, or until a NOTIFY (or stop) wakes it.
  private waitForWork(): Promise<void> {
    return this.sleepUnlessStopped(this.pollMs);
  }

  // ---- ownership -----------------------------------------------------------

  private async rebalance(): Promise<void> {
    const s = this.session!;
    this.lastRebalance = Date.now();

    // Refresh the informational heartbeat, and count live relays from the locks.
    await s.query(`UPDATE relay_members SET heartbeat_at = now() WHERE relay_id = $1`, [this.opts.relayId]);
    const { rows } = await s.query<{ live: number }>(
      `SELECT COUNT(*)::int AS live FROM pg_locks
       WHERE locktype = 'advisory' AND granted AND objsubid = 2 AND classid = $1::oid`,
      [MEMBER_LOCK_NS],
    );
    const target = fairShare(rows[0]!.live);
    const before = [...this.owned];

    // Over share: give back the highest-numbered partitions. This runs between
    // batches, so a released partition never has a published-but-unmarked batch.
    while (this.owned.size > target) {
      const p = Math.max(...this.owned);
      await s.query(`SELECT pg_advisory_unlock($1, $2)`, [PARTITION_LOCK_NS, p]);
      this.owned.delete(p);
    }

    // Under share: try to take free partitions. pg_try_advisory_lock never
    // waits: it either takes the lock or reports it's held by someone else.
    // Two relays can't both get it, which is the whole coordination protocol.
    for (let p = 0; p < PARTITION_COUNT && this.owned.size < target; p++) {
      if (this.owned.has(p)) continue;
      const got = await s.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock($1, $2) AS ok`, [PARTITION_LOCK_NS, p]);
      if (got.rows[0]!.ok) this.owned.add(p);
    }

    const after = [...this.owned].sort((a, b) => a - b);
    if (after.join() !== before.sort((a, b) => a - b).join()) {
      this.log('ownership', { live: rows[0]!.live, target, owned: after });
    }
  }

  // ---- publish one batch ---------------------------------------------------

  // Returns true if it found rows (so the loop shouldn't sleep).
  private async processPartition(p: number): Promise<boolean> {
    const s = this.session!;

    // 1. Read. The lock predicate is a fence against our own bugs: if local
    //    state thinks we own p but Postgres says we don't, we read nothing.
    const { rows } = await s.query<OutboxRow>(
      `SELECT o.id::text, o.partition, o.aggregate_id, o.payload::text AS payload, o.trace_parent
       FROM outbox o
       WHERE o.partition = $1 AND o.sent_at IS NULL AND ${holdsPartitionLock('$1')}
       ORDER BY o.id
       LIMIT $2`,
      [p, this.batchSize],
    );
    if (rows.length === 0) return false;

    // 2. Publish. All-or-nothing per batch; on failure nothing is marked and
    //    the same rows go out again, in the same order, next round (F9).
    try {
      await this.opts.publisher.publish(rows);
      this.publishAttempt = 0;
      this.stats.published += rows.length;
    } catch (err) {
      this.stats.publishFailures++;
      const wait = backoffMs(this.publishAttempt++);
      this.log('publish_failed', { partition: p, rows: rows.length, error: (err as Error).message, retryInMs: Math.round(wait) });
      await sleep(wait);
      return false;
    }

    await this.opts.hooks?.afterPublish?.(p, rows, this.sessionPid);

    // chaos.crashAfterPublishBatch (F8 scenario only): die between publish and
    // mark, the exact gap the outbox's at-least-once guarantee is about.
    this.batchesPublished++;
    if (chaos.crashAfterPublishBatch > 0 && this.batchesPublished === chaos.crashAfterPublishBatch) {
      this.log('CHAOS_CRASH_AFTER_PUBLISH', { partition: p, rows: rows.length });
      process.exit(137);
    }

    // 3. Mark, on the same session, fenced by the lock again. If the session
    //    died, this throws and the loop resets. If it lives but lost the lock,
    //    it updates 0 rows. Either way, a relay that no longer owns p can't
    //    mark p's rows; the new owner republishes them (duplicates the
    //    consumer drops by account_seq).
    const ids = rows.map((r) => r.id);
    const marked = await s.query(
      `UPDATE outbox o SET sent_at = now()
       WHERE o.id = ANY($1::bigint[]) AND o.partition = $2 AND o.sent_at IS NULL
         AND ${holdsPartitionLock('$2')}`,
      [ids, p],
    );
    this.stats.marked += marked.rowCount ?? 0;
    if ((marked.rowCount ?? 0) !== rows.length) {
      this.stats.fenced++;
      this.owned.delete(p);
      this.log('fenced', { partition: p, published: rows.length, marked: marked.rowCount });
    }
    return true;
  }
}
