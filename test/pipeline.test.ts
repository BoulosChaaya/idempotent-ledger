// The whole pipeline on real Redpanda: API transfers → outbox → relays →
// Kafka → projector → projection, then the end-to-end audits:
//   A5  per account, projection last_seq = ledger entry_seq
//   A7  per account, projected balance = ledger balance
// Runs where KAFKA_BROKERS is set (the Compose test service); skipped elsewhere.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { Projector } from '../src/projector/projector.js';
import { KafkaPublisher } from '../src/relay/publisher.js';
import { Relay } from '../src/relay/relay.js';
import { fundedCustomer, newKey, testPool, transferOk } from './helpers.js';

const brokers = process.env.KAFKA_BROKERS?.split(',');
const relayUrl = process.env.RELAY_DATABASE_URL;
const projectorUrl = process.env.PROJECTOR_DATABASE_URL;
const topic = 'ledger.entries';

describe.skipIf(!brokers)('pipeline on real Redpanda', () => {
  let pool: pg.Pool;
  let ledger: LedgerService;

  beforeAll(() => {
    pool = testPool(5);
    ledger = new LedgerService(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // Accounts whose ledger and projection disagree, out of `accounts`.
  async function mismatches(accounts: string[]): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT a.id::text FROM accounts a
       LEFT JOIN projected_accounts p ON p.account_id = a.id
       WHERE a.id = ANY($1::bigint[])
         AND (p.account_id IS NULL OR p.balance <> a.balance OR p.last_seq <> a.entry_seq)`,
      [accounts],
    );
    return rows.map((r) => r.id);
  }

  async function duplicatesCounted(): Promise<number> {
    const { rows } = await pool.query<{ v: string }>(`SELECT value::text AS v FROM projector_counters WHERE name = 'duplicate'`);
    return Number(rows[0]!.v);
  }

  it('A5 + A7 hold with two relays, including a relay whose session is cut mid-batch (F14)', async () => {
    const dupBefore = await duplicatesCounted();
    // Filled once the accounts exist; the cut hook reads it.
    let ids: string[] = [];

    const projector = new Projector({
      databaseUrl: projectorUrl!,
      brokers: brokers!,
      topic,
      groupId: `test-projector-${newKey()}`,
      log: () => {},
    });

    let cut = false;
    // The cut hook is on BOTH relays and fires once, on whichever first
    // publishes a batch with our events. With the hook on one relay only, the
    // other could win the race for the partitions and publish everything, and
    // the cut would never happen (a flaky test, seen in CI on PR #11).
    const relay = (id: string, withCut: boolean): Relay =>
      new Relay({
        relayId: id,
        databaseUrl: relayUrl!,
        publisher: new KafkaPublisher({ brokers: brokers!, topic, clientId: id }),
        pollMs: 100,
        rebalanceMs: 100,
        log: () => {},
        ...(withCut
          ? {
              hooks: {
                // Once: after publishing a batch with our events, kill this
                // relay's DB session before it can mark them sent.
                afterPublish: async (_p, rows, pid) => {
                  if (cut || !rows.some((r) => ids.includes(r.aggregate_id))) return;
                  cut = true;
                  const admin = new pg.Client({ connectionString: relayUrl });
                  admin.on('error', () => {});
                  await admin.connect();
                  await admin.query(`SELECT pg_terminate_backend($1)`, [pid]);
                  await admin.end();
                },
              },
            }
          : {}),
      });
    const relays = [relay('pipe-r1', true), relay('pipe-r2', true)];

    await projector.start();
    for (const r of relays) await r.start();
    try {
      // Traffic only after the two relays have split the partitions, so both
      // really take part, as the test name says.
      const splitBy = Date.now() + 20_000;
      while (!relays.every((r) => r.owned.size === 6) && Date.now() < splitBy) await new Promise((r) => setTimeout(r, 100));
      expect(relays.map((r) => r.owned.size)).toEqual([6, 6]);

      const accts = await Promise.all(Array.from({ length: 5 }, () => fundedCustomer(ledger, 50_000n)));
      // Include the system accounts that funded them: they appear in events too.
      ids = accts.flatMap((a) => [a.id.toString(), a.source.toString()]);
      for (let i = 0; i < 40; i++) {
        const from = accts[i % 5]!;
        const to = accts[(i + 2) % 5]!;
        await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: from.id, toAccountId: to.id, amount: BigInt(1 + (i % 7)) });
      }

      const deadline = Date.now() + 45_000;
      let bad = await mismatches(ids);
      while (bad.length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        bad = await mismatches(ids);
      }
      expect(bad).toEqual([]); // A5 + A7 for every account involved
      expect(cut).toBe(true);
      expect(await duplicatesCounted()).toBeGreaterThan(dupBefore); // the cut batch arrived twice, and was dropped
    } finally {
      for (const r of relays) await r.stop();
      await projector.stop();
    }
  }, 60_000);
});
