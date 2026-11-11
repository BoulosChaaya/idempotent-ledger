// Fix 11 (game day 2, round 5): an outbox row's created_at is when the row
// was written, not when its transaction began, so outbox lag (sent_at -
// created_at) measures the relay, not the transfer's own wait for a lock.

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { fundedCustomer, newKey, testPool, transferOk } from './helpers.js';

let pool: pg.Pool;
let other: pg.Pool;
let ledger: LedgerService;

beforeAll(() => {
  pool = testPool();
  other = testPool(1);
  ledger = new LedgerService(pool);
});

afterAll(async () => {
  await other.end();
  await pool.end();
});

describe('outbox.created_at', () => {
  it('is stamped after the transfer waited for its locks, not at transaction start', async () => {
    const { id, source } = await fundedCustomer(ledger, 0n);
    const holdMs = 500; // under the 1 s lock_timeout

    // Another session holds the destination row; the transfer waits for it.
    const holder = await other.connect();
    let transfer;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [id]);
      const pending = transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: source, toAccountId: id, amount: 3n });
      await new Promise((r) => setTimeout(r, holdMs));
      await holder.query('COMMIT');
      transfer = await pending;
    } finally {
      holder.release();
    }

    const { rows } = await pool.query<{ waited_ms: number }>(
      `SELECT EXTRACT(EPOCH FROM (o.created_at - t.created_at)) * 1000 AS waited_ms
       FROM outbox o JOIN transfers t ON t.id::text = o.payload::jsonb->>'transfer_id'
       WHERE t.id = $1`,
      [transfer.id],
    );
    expect(rows).toHaveLength(2);
    // transfers.created_at is the transaction's start (now()); the outbox rows
    // were written after the lock wait (clock_timestamp()).
    for (const r of rows) expect(Number(r.waited_ms)).toBeGreaterThanOrEqual(holdMs * 0.8);
  }, 15_000);
});
