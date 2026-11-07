// Phase 3a: the transfer writes per-account sequence numbers and one outbox
// event per entry, in the same transaction (outbox-design.md §2, §3).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { type EntryPostedEvent, LedgerService, type TransferCommand } from '../src/ledger/ledger.service.js';
import { fundedCustomer, newKey, testPool, transferOk } from './helpers.js';

let pool: pg.Pool;
let ledger: LedgerService;

beforeAll(() => {
  pool = testPool(10);
  ledger = new LedgerService(pool);
});

afterAll(async () => {
  await pool.end();
});

interface OutboxRow {
  event_id: string;
  aggregate_id: string;
  partition: number;
  payload: EntryPostedEvent;
  sent_at: Date | null;
}

async function eventsForTransfer(transferId: string): Promise<OutboxRow[]> {
  const { rows } = await pool.query<OutboxRow>(
    `SELECT event_id::text, aggregate_id, partition, payload, sent_at FROM outbox
     WHERE payload->>'transfer_id' = $1 ORDER BY id`,
    [transferId],
  );
  return rows;
}

async function seqsFor(accountId: bigint): Promise<string[]> {
  const { rows } = await pool.query<{ s: string }>(
    `SELECT account_seq::text AS s FROM entries WHERE account_id = $1 ORDER BY account_seq`,
    [accountId.toString()],
  );
  return rows.map((r) => r.s);
}

describe('outbox events', () => {
  it('a transfer writes two events, one per entry, matching the entries', async () => {
    const a = await fundedCustomer(ledger, 1_000n);
    const b = await fundedCustomer(ledger, 0n);
    const t = await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: b.id, amount: 300n });

    const events = await eventsForTransfer(t.id);
    expect(events).toHaveLength(2);
    const [debit, credit] = events as [OutboxRow, OutboxRow];

    expect(debit.aggregate_id).toBe(a.id.toString());
    expect(debit.payload).toMatchObject({
      event_type: 'entry.posted',
      event_id: debit.event_id,
      transfer_id: t.id,
      account_id: a.id.toString(),
      account_seq: '2', // seq 1 was the funding transfer
      amount: '-300',
      balance_after: '700',
    });
    expect(credit.payload).toMatchObject({
      account_id: b.id.toString(),
      account_seq: '1',
      amount: '300',
      balance_after: '300',
    });
    for (const e of events) {
      expect(e.sent_at).toBeNull();
      expect(e.partition).toBeGreaterThanOrEqual(0);
      expect(e.partition).toBeLessThan(12);
    }
  });

  it('an account always maps to the same partition', async () => {
    const a = await fundedCustomer(ledger, 1_000n);
    const b = await fundedCustomer(ledger, 0n);
    for (let i = 0; i < 3; i++) {
      await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: b.id, amount: 1n });
    }
    const { rows } = await pool.query<{ n: string }>(
      `SELECT COUNT(DISTINCT partition)::text AS n FROM outbox WHERE aggregate_id = $1`,
      [a.id.toString()],
    );
    expect(rows[0]!.n).toBe('1');
  });

  it('rejected transfers (409, 404) and replays write no events', async () => {
    const a = await fundedCustomer(ledger, 10n);
    const b = await fundedCustomer(ledger, 0n);
    const before = await pool.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM outbox`);

    await ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: b.id, amount: 11n });
    await ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: 9_000_000_000n, amount: 1n });
    const cmd: TransferCommand = { idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: b.id, amount: 5n };
    await ledger.transfer(cmd);
    await ledger.transfer(cmd); // replay

    const after = await pool.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM outbox`);
    expect(Number(after.rows[0]!.n) - Number(before.rows[0]!.n)).toBe(2); // only the one real transfer
  });

  it('NOTIFY outbox arrives after commit', async () => {
    const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await listener.connect();
    try {
      await listener.query('LISTEN outbox');
      const got = new Promise<string>((resolve) => listener.once('notification', (n) => resolve(n.channel)));
      // A non-zero amount: fundedCustomer skips the transfer for 0.
      await fundedCustomer(ledger, 1n); // funding transfer commits → NOTIFY
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no NOTIFY')), 3_000));
      await expect(Promise.race([got, timeout])).resolves.toBe('outbox');
    } finally {
      await listener.end();
    }
  });
});

describe('per-account sequence under concurrency', () => {
  it('30 concurrent transfers on one account → seqs 1..n with no gaps or duplicates', async () => {
    const a = await fundedCustomer(ledger, 10_000n); // seq 1 on a
    const others = await Promise.all(Array.from({ length: 5 }, () => fundedCustomer(ledger, 10_000n)));

    // a sends to some, others send to a: interleaved debits and credits on a.
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => {
        const other = others[i % others.length]!;
        return i % 2 === 0
          ? transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: other.id, amount: 3n })
          : transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: other.id, toAccountId: a.id, amount: 3n });
      }),
    );

    const seqs = await seqsFor(a.id);
    expect(seqs).toEqual(Array.from({ length: 31 }, (_, i) => String(i + 1)));
    const { rows } = await pool.query<{ entry_seq: string }>(`SELECT entry_seq::text FROM accounts WHERE id = $1`, [
      a.id.toString(),
    ]);
    expect(rows[0]!.entry_seq).toBe('31');
  });
});

describe('outbox audits', () => {
  it('every entry has exactly one event with the same account, seq and amount', async () => {
    const { rows } = await pool.query(
      `SELECT e.id FROM entries e
       LEFT JOIN outbox o
         ON o.aggregate_id = e.account_id::text
        AND (o.payload->>'account_seq')::bigint = e.account_seq
        AND (o.payload->>'amount')::bigint = e.amount
        AND (o.payload->>'transfer_id')::uuid = e.transfer_id
       GROUP BY e.id HAVING COUNT(o.id) <> 1`,
    );
    expect(rows).toEqual([]);
  });

  it('per account, entry_seq = number of entries = max account_seq', async () => {
    const { rows } = await pool.query(
      `SELECT a.id FROM accounts a LEFT JOIN entries e ON e.account_id = a.id
       GROUP BY a.id, a.entry_seq
       HAVING a.entry_seq <> COUNT(e.id) OR a.entry_seq <> COALESCE(MAX(e.account_seq), 0)`,
    );
    expect(rows).toEqual([]);
  });
});

describe('NOTIFY is not sent for rolled-back work', () => {
  it('a rejected transfer (409) still commits its key but sends no NOTIFY', async () => {
    const a = await fundedCustomer(ledger, 1n);
    const b = await fundedCustomer(ledger, 0n);
    const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await listener.connect();
    try {
      await listener.query('LISTEN outbox');
      let notified = false;
      listener.on('notification', () => {
        notified = true;
      });
      const out = await ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: b.id, amount: 5n });
      expect(out.status).toBe(409);
      await new Promise((r) => setTimeout(r, 300));
      expect(notified).toBe(false);
    } finally {
      await listener.end();
    }
  });
});
