// Phase 2: idempotency keys against real Postgres (design.md F3, F4, F5, I3).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { fingerprint } from '../src/ledger/idempotency.js';
import { LedgerService, type TransferCommand } from '../src/ledger/ledger.service.js';
import { fundedCustomer, newKey, testPool, transfersWithKey } from './helpers.js';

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

async function pair(fromCents: bigint): Promise<{ from: bigint; to: bigint }> {
  const a = await fundedCustomer(ledger, fromCents);
  const b = await fundedCustomer(ledger, 0n);
  return { from: a.id, to: b.id };
}

describe('fingerprint', () => {
  it('is the same for the same fields in any order, and differs for any change', () => {
    const a = fingerprint('op', { x: 1n, y: 2n });
    expect(a.equals(fingerprint('op', { y: 2n, x: 1n }))).toBe(true);
    expect(a.equals(fingerprint('op', { x: 1n, y: 3n }))).toBe(false);
    expect(a.equals(fingerprint('other', { x: 1n, y: 2n }))).toBe(false);
    expect(a).toHaveLength(32);
  });
});

describe('F3: retry after a lost response', () => {
  it('same key + same payload → stored 201 replayed, money moved once', async () => {
    const { from, to } = await pair(1_000n);
    const cmd: TransferCommand = { idempotencyKey: newKey(), fromAccountId: from, toAccountId: to, amount: 250n };

    const first = await ledger.transfer(cmd);
    const retry = await ledger.transfer(cmd); // the client never saw `first`

    expect(first).toMatchObject({ status: 201, replayed: false });
    expect(retry).toMatchObject({ status: 201, replayed: true });
    // Compare as the client would see them (JSON on the wire).
    expect(JSON.stringify(retry.body)).toBe(JSON.stringify(first.body));
    expect(await transfersWithKey(pool, cmd.idempotencyKey)).toBe(1);
    expect(await balance(from)).toBe(750n);
    expect(await balance(to)).toBe(250n);
  });

  it('a stored 409 is replayed even after the account is funded', async () => {
    const { from, to } = await pair(0n);
    const cmd: TransferCommand = { idempotencyKey: newKey(), fromAccountId: from, toAccountId: to, amount: 50n };

    expect((await ledger.transfer(cmd)).status).toBe(409);

    // Fund the account, then retry the SAME request with the SAME key.
    const source = BigInt((await ledger.createAccount('system')).id);
    await ledger.transfer({ idempotencyKey: newKey(), fromAccountId: source, toAccountId: from, amount: 100n });
    const retry = await ledger.transfer(cmd);

    // Same key means same answer. A new attempt needs a new key.
    expect(retry).toMatchObject({ status: 409, replayed: true });
    expect(await balance(from)).toBe(100n);
    expect(await transfersWithKey(pool, cmd.idempotencyKey)).toBe(0);
  });
});

describe('F4: duplicate requests in flight at the same time', () => {
  it('10 concurrent requests with one key → applied once, all get the same 201', async () => {
    const { from, to } = await pair(1_000n);
    const cmd: TransferCommand = { idempotencyKey: newKey(), fromAccountId: from, toAccountId: to, amount: 100n };

    const outcomes = await Promise.all(Array.from({ length: 10 }, () => ledger.transfer(cmd)));

    expect(outcomes.every((o) => o.status === 201)).toBe(true);
    expect(outcomes.filter((o) => !o.replayed)).toHaveLength(1);
    const bodies = new Set(outcomes.map((o) => JSON.stringify(o.body)));
    expect(bodies.size).toBe(1);
    expect(await transfersWithKey(pool, cmd.idempotencyKey)).toBe(1);
    expect(await balance(from)).toBe(900n);
  });

  it('concurrent same-key requests on many accounts at once → each key applied exactly once', async () => {
    const pairs = await Promise.all(Array.from({ length: 5 }, () => pair(1_000n)));
    const cmds = pairs.map(
      (p): TransferCommand => ({ idempotencyKey: newKey(), fromAccountId: p.from, toAccountId: p.to, amount: 10n }),
    );
    // Each command sent 4 times, all 20 requests interleaved.
    await Promise.all(cmds.flatMap((c) => Array.from({ length: 4 }, () => ledger.transfer(c))));

    for (const c of cmds) expect(await transfersWithKey(pool, c.idempotencyKey)).toBe(1);
    for (const p of pairs) expect(await balance(p.from)).toBe(990n);
  });
});

describe('F5: same key, different payload', () => {
  it('→ idempotency_key_reused (422), the original stands', async () => {
    const { from, to } = await pair(1_000n);
    const key = newKey();
    await ledger.transfer({ idempotencyKey: key, fromAccountId: from, toAccountId: to, amount: 100n });

    const p = ledger.transfer({ idempotencyKey: key, fromAccountId: from, toAccountId: to, amount: 999n });
    await expect(p).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    expect(await balance(from)).toBe(900n);
    expect(await transfersWithKey(pool, key)).toBe(1);
  });

  it('a different payload arriving while the original is in flight also → 422', async () => {
    const { from, to } = await pair(1_000n);
    const key = newKey();
    const results = await Promise.allSettled([
      ledger.transfer({ idempotencyKey: key, fromAccountId: from, toAccountId: to, amount: 100n }),
      ledger.transfer({ idempotencyKey: key, fromAccountId: from, toAccountId: to, amount: 200n }),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: 'idempotency_key_reused' });
    expect(await transfersWithKey(pool, key)).toBe(1);
  });
});

describe('I3 audit', () => {
  it('every stored key has a response; every transfer has a key that recorded 201', async () => {
    const pending = await pool.query(`SELECT key FROM idempotency_keys WHERE status_code IS NULL`);
    expect(pending.rows).toEqual([]);
    const orphans = await pool.query(
      `SELECT t.id FROM transfers t LEFT JOIN idempotency_keys k ON k.key = t.idempotency_key
       WHERE k.key IS NULL OR k.status_code <> 201`,
    );
    expect(orphans.rows).toEqual([]);
  });
});
