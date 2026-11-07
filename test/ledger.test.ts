// Phase 1: double-entry transfers against real Postgres.
// Each test creates its own accounts, so tests never depend on each other.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { LedgerError } from '../src/ledger/errors.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { deadlockCount, fundedCustomer, newKey, testPool } from './helpers.js';

let pool: pg.Pool;
let ledger: LedgerService;

beforeAll(() => {
  pool = testPool(10);
  ledger = new LedgerService(pool);
});

afterAll(async () => {
  await pool.end();
});

async function balance(id: bigint): Promise<bigint> {
  return BigInt((await ledger.getAccount(id)).balance);
}

async function entriesFor(transferId: string): Promise<{ account_id: string; amount: string }[]> {
  const { rows } = await pool.query<{ account_id: string; amount: string }>(
    `SELECT account_id::text, amount::text FROM entries WHERE transfer_id = $1 ORDER BY amount`,
    [transferId],
  );
  return rows;
}

async function expectLedgerError(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(LedgerError);
  await expect(p).rejects.toMatchObject({ code });
}

describe('transfer: happy path', () => {
  it('moves money with two entries that sum to zero (I1, I2)', async () => {
    const a = await fundedCustomer(ledger, 1_000n);
    const b = await fundedCustomer(ledger, 0n);

    const t = await ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: b.id, amount: 300n });

    expect(t.amount).toBe('300');
    expect(await entriesFor(t.id)).toEqual([
      { account_id: a.id.toString(), amount: '-300' },
      { account_id: b.id.toString(), amount: '300' },
    ]);
    expect(await balance(a.id)).toBe(700n);
    expect(await balance(b.id)).toBe(300n);
  });

  it('lets system accounts go negative (that is how money enters)', async () => {
    const { source } = await fundedCustomer(ledger, 5_000n);
    expect(await balance(source)).toBe(-5_000n);
  });
});

describe('transfer: rejected requests write nothing', () => {
  it('insufficient funds → insufficient_funds, balances unchanged (I4)', async () => {
    const a = await fundedCustomer(ledger, 100n);
    const b = await fundedCustomer(ledger, 0n);
    const key = newKey();

    await expectLedgerError(
      ledger.transfer({ idempotencyKey: key, fromAccountId: a.id, toAccountId: b.id, amount: 101n }),
      'insufficient_funds',
    );
    expect(await balance(a.id)).toBe(100n);
    expect(await balance(b.id)).toBe(0n);
    const { rowCount } = await pool.query(`SELECT 1 FROM transfers WHERE idempotency_key = $1`, [key]);
    expect(rowCount).toBe(0);
  });

  it('unknown account → account_not_found', async () => {
    const a = await fundedCustomer(ledger, 100n);
    await expectLedgerError(
      ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: 9_000_000_000n, amount: 1n }),
      'account_not_found',
    );
    expect(await balance(a.id)).toBe(100n);
  });

  it('same account on both sides → validation_failed', async () => {
    const a = await fundedCustomer(ledger, 100n);
    await expectLedgerError(
      ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: a.id, amount: 1n }),
      'validation_failed',
    );
  });

  it('reused idempotency key → duplicate_idempotency_key, applied once (Phase 1 behaviour)', async () => {
    const a = await fundedCustomer(ledger, 100n);
    const b = await fundedCustomer(ledger, 0n);
    const key = newKey();
    await ledger.transfer({ idempotencyKey: key, fromAccountId: a.id, toAccountId: b.id, amount: 10n });
    await expectLedgerError(
      ledger.transfer({ idempotencyKey: key, fromAccountId: a.id, toAccountId: b.id, amount: 10n }),
      'duplicate_idempotency_key',
    );
    expect(await balance(a.id)).toBe(90n);
  });
});

describe('transfer: concurrency', () => {
  // F1 / I7. A→B and B→A at the same time. With from→to lock order this
  // deadlocks within a few rounds; with sorted order it never does.
  it('opposite-direction transfers never deadlock', async () => {
    const a = await fundedCustomer(ledger, 10_000n);
    const b = await fundedCustomer(ledger, 10_000n);
    const before = await deadlockCount(pool);

    const rounds = 50;
    const results = await Promise.allSettled(
      Array.from({ length: rounds }, (_, i) =>
        i % 2 === 0
          ? ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: b.id, amount: 7n })
          : ledger.transfer({ idempotencyKey: newKey(), fromAccountId: b.id, toAccountId: a.id, amount: 7n }),
      ),
    );

    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(await deadlockCount(pool)).toBe(before);
    // 25 each way of the same amount: both balances end where they started.
    expect(await balance(a.id)).toBe(10_000n);
    expect(await balance(b.id)).toBe(10_000n);
  });

  // F2 / I4. 20 concurrent debits of 10 from a balance of 100: if two of them
  // read the same balance (lost update), more than 10 would succeed.
  it('concurrent debits cannot overdraw', async () => {
    const a = await fundedCustomer(ledger, 100n);
    const sink = await fundedCustomer(ledger, 0n);

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        ledger.transfer({ idempotencyKey: newKey(), fromAccountId: a.id, toAccountId: sink.id, amount: 10n }),
      ),
    );

    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toBe(10);
    expect(failed.every((r) => (r.reason as LedgerError).code === 'insufficient_funds')).toBe(true);
    expect(await balance(a.id)).toBe(0n);
    expect(await balance(sink.id)).toBe(100n);
  });
});

describe('ledger-wide invariants after this file ran', () => {
  it('A1: all entries sum to zero', async () => {
    const { rows } = await pool.query<{ total: string | null }>(`SELECT SUM(amount)::text AS total FROM entries`);
    expect(rows[0]!.total ?? '0').toBe('0');
  });

  it('A2: every transfer has exactly two entries summing to zero', async () => {
    const { rows } = await pool.query(
      `SELECT t.id FROM transfers t LEFT JOIN entries e ON e.transfer_id = t.id
       GROUP BY t.id HAVING COUNT(e.id) <> 2 OR COALESCE(SUM(e.amount), 0) <> 0`,
    );
    expect(rows).toEqual([]);
  });

  it('A4: every cached balance equals the sum of its entries', async () => {
    const { rows } = await pool.query(
      `SELECT a.id FROM accounts a LEFT JOIN entries e ON e.account_id = a.id
       GROUP BY a.id, a.balance HAVING a.balance <> COALESCE(SUM(e.amount), 0)`,
    );
    expect(rows).toEqual([]);
  });
});
