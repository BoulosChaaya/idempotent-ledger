// The monitor's reads (src/monitor/snapshot.ts) against real Postgres and
// Redpanda, as the real ledger_monitor role. Also proves that role's limits:
// read-only, time-boxed, and blind to everything it doesn't need (decision 0011).

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { KafkaLagReader } from '../src/monitor/kafka-lag-reader.js';
import { readDb } from '../src/monitor/snapshot.js';
import { PARTITION_COUNT } from '../src/relay/partitions.js';
import { fundedCustomer, newKey, testPool, transferOk } from './helpers.js';

const monitorUrl = process.env.MONITOR_DATABASE_URL;
const brokers = process.env.KAFKA_BROKERS;
if (!monitorUrl) throw new Error('MONITOR_DATABASE_URL must point at the ledger DB as ledger_monitor');

let monitor: pg.Pool;
let app: pg.Pool;
let ledger: LedgerService;

beforeAll(() => {
  monitor = new pg.Pool({ connectionString: monitorUrl, max: 2 });
  app = testPool();
  ledger = new LedgerService(app);
});

afterAll(async () => {
  await monitor.end();
  await app.end();
});

async function sqlState(sql: string): Promise<string | undefined> {
  try {
    await monitor.query(sql);
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

describe('monitor DB snapshot', () => {
  it('reports all 12 partitions, and the ledger sums to zero (I1)', async () => {
    const s = await readDb(monitor);
    expect(s.backlog.map((b) => b.partition)).toEqual([...Array(PARTITION_COUNT).keys()]);
    for (const b of s.backlog) {
      expect(b.unsent).toBeGreaterThanOrEqual(0);
      expect(b.oldestAgeSeconds).toBeGreaterThanOrEqual(0);
    }
    expect(s.ledgerSum).toBe(0n);
    expect(s.maxOwnersPerPartition).toBeLessThanOrEqual(1);
    expect(Object.keys(s.projectorCounters)).toEqual(
      expect.arrayContaining(['applied', 'duplicate', 'early', 'rejected', 'balance_mismatch']),
    );
  });

  it('sees a new transfer as unsent outbox rows (no relays run during tests)', async () => {
    const before = await readDb(monitor);
    const { id } = await fundedCustomer(ledger, 1_000n);
    const to = BigInt((await ledger.createAccount('customer')).id);
    await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: id, toAccountId: to, amount: 10n });
    const after = await readDb(monitor);

    const total = (s: typeof before): number => s.backlog.reduce((n, b) => n + b.unsent, 0);
    // Funding (2 entries) + the transfer (2 entries) = at least 4 new events.
    expect(total(after)).toBeGreaterThanOrEqual(total(before) + 4);
    expect(Math.max(...after.backlog.map((b) => b.oldestAgeSeconds))).toBeGreaterThanOrEqual(0);
    expect(after.ledgerSum).toBe(0n);
    // No projector runs during tests either: the 4 new entries are unprojected.
    // Counted per account, so fixture rows elsewhere can't cancel them out.
    expect(after.projectionLagEntries).toBeGreaterThanOrEqual(before.projectionLagEntries + 4n);
  });

  it('never reports negative projection lag, even with projection rows the ledger lacks', async () => {
    const s = await readDb(monitor);
    expect(s.projectionLagEntries).toBeGreaterThanOrEqual(0n);
  });
});

describe('ledger_monitor role limits', () => {
  it('is read-only and time-boxed at the role level', async () => {
    const ro = await monitor.query<{ v: string }>(`SELECT current_setting('default_transaction_read_only') AS v`);
    expect(ro.rows[0]!.v).toBe('on');
    const st = await monitor.query<{ v: string }>(`SELECT current_setting('statement_timeout') AS v`);
    expect(st.rows[0]!.v).toBe('2s');
  });

  it("can't read what it doesn't need", async () => {
    // 42501 = insufficient_privilege
    expect(await sqlState(`SELECT * FROM transfers LIMIT 1`)).toBe('42501');
    expect(await sqlState(`SELECT payload FROM outbox LIMIT 1`)).toBe('42501');
    expect(await sqlState(`SELECT response_body FROM idempotency_keys LIMIT 1`)).toBe('42501');
    expect(await sqlState(`SELECT * FROM entries LIMIT 1`)).toBe('42501');
    expect(await sqlState(`SELECT balance FROM projected_accounts LIMIT 1`)).toBe('42501');
  });

  it('sees another session\'s open transaction and lock waits, but not its SQL', async () => {
    const { id } = await fundedCustomer(ledger, 100n);
    // Someone else's transaction, left open holding a row lock (game day 2, round 5).
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: 'test-forgotten-tx' });
    const waiter = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: 'test-waiter' });
    await holder.connect();
    await waiter.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [id]);
      const waiting = waiter.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [id]).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1_200));

      const { activity } = await readDb(monitor);
      expect(activity.oldestApplication).toBe('test-forgotten-tx');
      expect(activity.oldestState).toBe('idle in transaction');
      expect(activity.oldestTransactionSeconds).toBeGreaterThanOrEqual(1);
      expect(activity.lockWaiters).toBeGreaterThanOrEqual(1);

      // The monitor itself still can't read other sessions' SQL or transaction times.
      const { rows } = await monitor.query<{ query: string | null; xact_start: Date | null }>(
        `SELECT query, xact_start FROM pg_stat_activity WHERE application_name = 'test-forgotten-tx'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.query).not.toContain('FOR UPDATE');
      expect(rows[0]!.xact_start).toBeNull();

      await holder.query('ROLLBACK');
      await waiting;
    } finally {
      await holder.end();
      await waiter.end();
    }
    // And no transaction is reported once nothing is open (other tests' work is short).
    await expect.poll(async () => (await readDb(monitor)).activity.lockWaiters, { timeout: 5_000 }).toBe(0);
  }, 20_000);

  it("can't write, even where it can read", async () => {
    // 25006 = read_only_sql_transaction (the read-only check runs before the
    // privilege check); 42501 if that ever changes. Either way: refused.
    expect(['25006', '42501']).toContain(await sqlState(`UPDATE accounts SET balance = balance`));
    expect(['25006', '42501']).toContain(await sqlState(`DELETE FROM projector_counters`));
  });
});

// The child runs straight from source: Node 22 strips the TypeScript types.
const workerPath = join(__dirname, '../src/monitor/kafka-worker.ts');

describe('monitor Kafka reader isolation', () => {
  it('survives its Kafka child dying by SIGSEGV, counts it, and starts a new one', async () => {
    const reader = new KafkaLagReader({
      workerPath,
      // A broker nobody listens on: this test is about the process, not Kafka.
      env: { ...process.env, KAFKA_BROKERS: '127.0.0.1:1', KAFKA_WORKER_ALLOW_CRASH: '1' },
    });
    try {
      await expect(reader.read(8_000)).rejects.toThrow(); // child up, Kafka unreachable
      reader.crashChildForTest();
      await expect.poll(() => reader.restarts, { timeout: 5_000 }).toBe(1);
      // Backing off: no child for ~1 s, reported as an error, not a hang.
      await expect(reader.read(1_000)).rejects.toThrow('restarting');
      await new Promise((r) => setTimeout(r, 1_200));
      // A new child answers (with a Kafka error here), and nothing else crashed.
      await expect(reader.read(8_000)).rejects.not.toThrow('restarting');
      expect(reader.restarts).toBe(1);
    } finally {
      await reader.close();
    }
  }, 30_000);

  it('replaces a child that stops answering: the read times out and the child is killed', async () => {
    const events: string[] = [];
    const reader = new KafkaLagReader({
      workerPath,
      env: { ...process.env, KAFKA_BROKERS: '127.0.0.1:1', KAFKA_WORKER_TEST_HANG: '1' },
      log: (event, fields) => events.push(`${event}:${String(fields?.reason ?? fields?.signal ?? '')}`),
    });
    try {
      await expect(reader.read(1_000)).rejects.toThrow('timed out');
      await expect.poll(() => reader.restarts, { timeout: 5_000 }).toBe(1);
      expect(events).toContain('kafka_worker_recycled:timeout');
      expect(events).toContain('kafka_worker_exited:SIGKILL');
    } finally {
      await reader.close();
    }
  }, 30_000);

  it('replaces a child after repeated Kafka errors, so a stuck client gets a fresh start', async () => {
    const events: string[] = [];
    const reader = new KafkaLagReader({
      workerPath,
      // Kafka unreachable: every read is a Kafka error from a live child.
      env: { ...process.env, KAFKA_BROKERS: '127.0.0.1:1' },
      log: (event, fields) => events.push(`${event}:${String(fields?.reason ?? '')}`),
      recycleAfter: 2,
    });
    try {
      await expect(reader.read(10_000)).rejects.toThrow();
      expect(reader.restarts).toBe(0); // one error: keep the child
      await expect(reader.read(10_000)).rejects.toThrow();
      await expect.poll(() => reader.restarts, { timeout: 5_000 }).toBe(1);
      expect(events).toContain('kafka_worker_recycled:kafka_errors');
    } finally {
      await reader.close();
    }
  }, 60_000);
});

describe.skipIf(!brokers)('monitor Kafka lag', () => {
  it('reports one lag per topic partition; a group with no commits lags by the whole log', async () => {
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: brokers!.split(','), clientId: 'test-monitor' } });
    const admin = kafka.admin();
    await admin.connect();
    // Offsets read through the same child process the monitor uses, never
    // in this process (the native offset-fetch crash, kafka-worker.ts).
    const reader = new KafkaLagReader({
      workerPath,
      env: { ...process.env, KAFKA_GROUP_ID: `test-monitor-${newKey()}`, KAFKA_TOPIC: 'ledger.entries' },
    });
    try {
      const ends = await admin.fetchTopicOffsets('ledger.entries', {
        isolationLevel: KafkaJS.IsolationLevel.READ_COMMITTED,
      });
      // A brand-new group can briefly fail while Redpanda creates its offsets
      // topic; the monitor treats that as "kafka down this scrape".
      let lag: Awaited<ReturnType<KafkaLagReader['read']>> | undefined;
      await expect
        .poll(
          async () => {
            lag = await reader.read(5_000).catch(() => undefined);
            return lag !== undefined;
          },
          { timeout: 20_000, interval: 1_000 },
        )
        .toBe(true);
      expect(lag!.map((l) => l.partition)).toEqual(ends.map((e) => e.partition).sort((a, b) => a - b));
      for (const l of lag!) {
        const e = ends.find((x) => x.partition === l.partition)!;
        expect(l.lag).toBe(Number(BigInt(e.high) - BigInt(e.low)));
      }
      // An unseen group never reaches fetchOffsets (fix 6), so no native crash.
      expect(reader.restarts).toBe(0);
    } finally {
      await reader.close();
      await admin.disconnect();
    }
  }, 40_000);

  // Fix 6: upstream #374 ("segmentation fault on fetchOffsets for unseen
  // groups") is intermittent, so this asks about several unseen groups, each
  // from a fresh child talking to the cluster for the first time: the case
  // the maintainers reproduced. None may crash.
  it('asks about groups the cluster has never seen without crashing its child', async () => {
    for (let i = 0; i < 4; i++) {
      const reader = new KafkaLagReader({
        workerPath,
        env: { ...process.env, KAFKA_GROUP_ID: `never-seen-${newKey()}`, KAFKA_TOPIC: 'ledger.entries' },
      });
      try {
        for (let j = 0; j < 2; j++) await reader.read(10_000).catch(() => undefined);
        expect(reader.restarts).toBe(0);
      } finally {
        await reader.close();
      }
    }
  }, 120_000);
});
