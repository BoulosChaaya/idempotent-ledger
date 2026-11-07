// Phase 3b: relay ownership, rebalancing, retries and fencing against real
// Postgres, with a fake publisher that records what would go to Kafka
// (outbox-design.md §3, §4; F9, F13, F14, F15; audit A8).

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { PARTITION_COUNT, PARTITION_LOCK_NS } from '../src/relay/partitions.js';
import type { OutboxRow, Publisher } from '../src/relay/publisher.js';
import { Relay, type RelayHooks } from '../src/relay/relay.js';
import { fundedCustomer, newKey, testPool, transferOk } from './helpers.js';

const relayUrl = process.env.RELAY_DATABASE_URL;
if (!relayUrl) throw new Error('RELAY_DATABASE_URL must point at the ledger DB as ledger_relay');

interface Published {
  event_id: string;
  account_id: string;
  account_seq: number;
}

class FakePublisher implements Publisher {
  readonly log: Published[] = [];
  failNext = 0;
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async publish(rows: OutboxRow[]): Promise<void> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('broker unavailable (fake)');
    }
    for (const r of rows) {
      const e = JSON.parse(r.payload) as { event_id: string; account_id: string; account_seq: string };
      this.log.push({ event_id: e.event_id, account_id: e.account_id, account_seq: Number(e.account_seq) });
    }
  }
}

let pool: pg.Pool;
let ledger: LedgerService;
const running: Relay[] = [];

beforeAll(() => {
  pool = testPool(10);
  ledger = new LedgerService(pool);
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
});

afterAll(async () => {
  await pool.end();
});

function startRelay(id: string, publisher: Publisher, hooks?: RelayHooks): Relay {
  const relay = new Relay({
    relayId: id,
    databaseUrl: relayUrl!,
    publisher,
    pollMs: 100,
    rebalanceMs: 100,
    batchSize: 20,
    log: () => {}, // quiet in tests
    ...(hooks ? { hooks } : {}),
  });
  running.push(relay);
  void relay.start();
  return relay;
}

async function waitFor(what: string, cond: () => Promise<boolean> | boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

// Some accounts with transfers among them. Returns account ids and how many
// entries each has, which is the account_seq each must reach.
async function traffic(transfers: number): Promise<{ accounts: string[]; entriesPer: Map<string, number> }> {
  const accts = await Promise.all(Array.from({ length: 4 }, () => fundedCustomer(ledger, 100_000n)));
  for (let i = 0; i < transfers; i++) {
    const from = accts[i % accts.length]!;
    const to = accts[(i + 1) % accts.length]!;
    await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: from.id, toAccountId: to.id, amount: 1n });
  }
  const accounts = accts.map((a) => a.id.toString());
  const { rows } = await pool.query<{ account_id: string; n: number }>(
    `SELECT account_id::text, COUNT(*)::int AS n FROM entries WHERE account_id = ANY($1::bigint[]) GROUP BY account_id`,
    [accounts],
  );
  return { accounts, entriesPer: new Map(rows.map((r) => [r.account_id, r.n])) };
}

async function unsentFor(accounts: string[]): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM outbox WHERE aggregate_id = ANY($1) AND sent_at IS NULL`,
    [accounts],
  );
  return rows[0]!.n;
}

// Partition → number of sessions holding its lock, from Postgres itself (A8).
async function lockHolders(): Promise<Map<number, number>> {
  const { rows } = await pool.query<{ p: number; holders: number }>(
    `SELECT objid::int AS p, COUNT(*)::int AS holders FROM pg_locks
     WHERE locktype = 'advisory' AND granted AND objsubid = 2 AND classid = $1::oid
     GROUP BY objid`,
    [PARTITION_LOCK_NS],
  );
  return new Map(rows.map((r) => [r.p, r.holders]));
}

// What the projector (Phase 4) will do: apply only account_seq = last + 1.
// Returns the last applied seq per account.
function applyInSeqOrder(log: Published[]): Map<string, number> {
  const last = new Map<string, number>();
  for (const e of log) {
    const l = last.get(e.account_id) ?? 0;
    if (e.account_seq === l + 1) last.set(e.account_id, e.account_seq);
  }
  return last;
}

describe('single relay', () => {
  it('drains every event once, in account_seq order per account', async () => {
    const { accounts, entriesPer } = await traffic(30);
    const pub = new FakePublisher();
    startRelay('r-solo', pub);

    await waitFor('outbox drained', async () => (await unsentFor(accounts)) === 0);

    const ours = pub.log.filter((e) => accounts.includes(e.account_id));
    expect(new Set(ours.map((e) => e.event_id)).size).toBe(ours.length); // no duplicates
    for (const a of accounts) {
      const seqs = ours.filter((e) => e.account_id === a).map((e) => e.account_seq);
      expect(seqs).toEqual(Array.from({ length: entriesPer.get(a)! }, (_, i) => i + 1)); // 1..n, in order
    }
  });

  it('owns all 12 partitions when alone', async () => {
    const r = startRelay('r-alone', new FakePublisher());
    await waitFor('12 owned', () => r.owned.size === PARTITION_COUNT);
  });
});

describe('several relays (F13, F15, A8)', () => {
  it('two relays split the partitions 6/6, each held by exactly one session', async () => {
    const a = startRelay('r-a', new FakePublisher());
    const b = startRelay('r-b', new FakePublisher());

    await waitFor('6/6 split', () => a.owned.size === 6 && b.owned.size === 6);
    const union = new Set([...a.owned, ...b.owned]);
    expect(union.size).toBe(PARTITION_COUNT);

    const holders = await lockHolders();
    expect(holders.size).toBe(PARTITION_COUNT);
    for (const n of holders.values()) expect(n).toBe(1);
  });

  it('three relays → 4/4/4; events flow and never double-publish without a failure', async () => {
    const { accounts, entriesPer } = await traffic(30);
    const pubs = [new FakePublisher(), new FakePublisher(), new FakePublisher()];
    const relays = pubs.map((p, i) => startRelay(`r-${i}`, p));

    await waitFor('4/4/4', () => relays.every((r) => r.owned.size === 4));
    await waitFor('drained', async () => (await unsentFor(accounts)) === 0);

    const ours = pubs.flatMap((p) => p.log).filter((e) => accounts.includes(e.account_id));
    expect(new Set(ours.map((e) => e.event_id)).size).toBe(ours.length);
    const applied = applyInSeqOrder(pubs.flatMap((p) => p.log));
    for (const a of accounts) expect(applied.get(a)).toBe(entriesPer.get(a));
  });

  it('F13: a relay leaves → the survivor takes all 12', async () => {
    const a = startRelay('r-stay', new FakePublisher());
    const b = startRelay('r-go', new FakePublisher());
    await waitFor('6/6', () => a.owned.size === 6 && b.owned.size === 6);

    await b.stop();
    running.splice(running.indexOf(b), 1);

    await waitFor('survivor owns 12', () => a.owned.size === PARTITION_COUNT, 3_000);
  });

  it('F15: a relay joins → ownership converges to 6/6 with no partition held twice', async () => {
    const a = startRelay('r-first', new FakePublisher());
    await waitFor('alone: 12', () => a.owned.size === PARTITION_COUNT);

    const b = startRelay('r-joiner', new FakePublisher());
    let maxHolders = 0;
    await waitFor('6/6 after join', async () => {
      for (const n of (await lockHolders()).values()) maxHolders = Math.max(maxHolders, n);
      return a.owned.size === 6 && b.owned.size === 6;
    });
    expect(maxHolders).toBe(1); // sampled throughout the handover
  });
});

describe('failures', () => {
  it('F9: publish failures mark nothing; the same rows go out again and nothing is lost', async () => {
    const { accounts, entriesPer } = await traffic(10);
    const pub = new FakePublisher();
    pub.failNext = 3;
    const r = startRelay('r-flaky', pub);

    await waitFor('drained after failures', async () => (await unsentFor(accounts)) === 0);
    expect(r.stats.publishFailures).toBeGreaterThanOrEqual(3);
    const applied = applyInSeqOrder(pub.log);
    for (const a of accounts) expect(applied.get(a)).toBe(entriesPer.get(a));
  });

  it('F14: session killed between publish and mark → nothing marked by the dead session, batch republished, still applies in order', async () => {
    const { accounts, entriesPer } = await traffic(10);
    const pub = new FakePublisher();
    let killed = false;

    // After the first batch with our rows is published, kill this relay's
    // Postgres session from outside, exactly as a network cut or a
    // `pg_terminate_backend` by an operator would.
    const hooks: RelayHooks = {
      afterPublish: async (_p, rows, pid) => {
        if (killed || !rows.some((r) => accounts.includes(r.aggregate_id))) return;
        killed = true;
        const admin = new pg.Client({ connectionString: relayUrl });
        admin.on('error', () => {});
        await admin.connect();
        await admin.query(`SELECT pg_terminate_backend($1)`, [pid]);
        await admin.end();
      },
    };
    const r = startRelay('r-cut', pub, hooks);

    await waitFor('drained after the cut', async () => (await unsentFor(accounts)) === 0);
    expect(killed).toBe(true);
    expect(r.stats.sessionResets).toBeGreaterThanOrEqual(1);

    const ours = pub.log.filter((e) => accounts.includes(e.account_id));
    const unique = new Set(ours.map((e) => e.event_id));
    expect(ours.length).toBeGreaterThan(unique.size); // the cut batch went out twice

    // The consumer rule still applies every entry exactly once, in order.
    const applied = applyInSeqOrder(pub.log);
    for (const a of accounts) expect(applied.get(a)).toBe(entriesPer.get(a));
  });
});

describe('A8 after all relays stopped', () => {
  it('no partition locks are left behind', async () => {
    expect((await lockHolders()).size).toBe(0);
  });
});
