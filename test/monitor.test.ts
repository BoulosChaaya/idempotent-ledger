// The monitor's reads (src/monitor/snapshot.ts) against real Postgres and
// Redpanda, as the real ledger_monitor role. Also proves that role's limits:
// read-only, time-boxed, and blind to everything it doesn't need (decision 0011).

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { readDb, readKafkaLag } from '../src/monitor/snapshot.js';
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

  it("can't write, even where it can read", async () => {
    // 25006 = read_only_sql_transaction (the read-only check runs before the
    // privilege check); 42501 if that ever changes. Either way: refused.
    expect(['25006', '42501']).toContain(await sqlState(`UPDATE accounts SET balance = balance`));
    expect(['25006', '42501']).toContain(await sqlState(`DELETE FROM projector_counters`));
  });
});

describe.skipIf(!brokers)('monitor Kafka lag', () => {
  it('reports one lag per topic partition; a group with no commits lags by the whole log', async () => {
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: brokers!.split(','), clientId: 'test-monitor' } });
    const admin = kafka.admin();
    await admin.connect();
    try {
      const ends = await admin.fetchTopicOffsets('ledger.entries', {
        isolationLevel: KafkaJS.IsolationLevel.READ_COMMITTED,
      });
      const lag = await readKafkaLag(admin, 'ledger.entries', `test-monitor-${newKey()}`);
      expect(lag.map((l) => l.partition)).toEqual(ends.map((e) => e.partition).sort((a, b) => a - b));
      for (const l of lag) {
        const e = ends.find((x) => x.partition === l.partition)!;
        expect(l.lag).toBe(Number(BigInt(e.high) - BigInt(e.low)));
      }
    } finally {
      await admin.disconnect();
    }
  });
});
