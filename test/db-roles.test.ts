// Phase 0 gate: one test against real Postgres in Docker.
// It also proves the security baseline (design.md §9): the API's role can
// write a transfer but cannot rewrite history (I5) or overdraw (I4).
// Every test runs inside a transaction that is rolled back, so the
// database is left untouched.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL must point at the ledger DB as ledger_app');

let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

// Run fn in a transaction and always roll back.
async function inRolledBackTx<T>(fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

// Postgres SQLSTATE of a failed query (42501 = insufficient_privilege,
// 23514 = check_violation). Asserting on codes, not messages, keeps tests
// stable across Postgres versions and locales.
async function sqlState(sql: string, params: unknown[] = []): Promise<string | undefined> {
  try {
    await client.query(sql, params);
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

async function seedTransfer(): Promise<{ transferId: string; from: string; to: string }> {
  const accounts = await client.query<{ id: string }>(
    `INSERT INTO accounts (kind, balance) VALUES ('system', 0), ('customer', 0) RETURNING id`,
  );
  const from = accounts.rows[0]!.id;
  const to = accounts.rows[1]!.id;
  const transfer = await client.query<{ id: string }>(
    `INSERT INTO transfers (idempotency_key, from_account, to_account, amount)
     VALUES ($1, $2, $3, 500) RETURNING id`,
    [`test-${crypto.randomUUID()}`, from, to],
  );
  const transferId = transfer.rows[0]!.id;
  await client.query(
    `INSERT INTO entries (transfer_id, account_id, amount, account_seq) VALUES ($1, $2, -500, 1), ($1, $3, 500, 1)`,
    [transferId, from, to],
  );
  return { transferId, from, to };
}

describe('ledger_app role against real Postgres', () => {
  it('connects as the least-privilege app role, not a superuser', async () => {
    const { rows } = await client.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]).toEqual({ current_user: 'ledger_app', rolsuper: false });
  });

  it('can write a balanced transfer (two entries summing to zero)', async () => {
    await inRolledBackTx(async () => {
      const { transferId } = await seedTransfer();
      const { rows } = await client.query<{ n: string; total: string }>(
        `SELECT COUNT(*) AS n, SUM(amount) AS total FROM entries WHERE transfer_id = $1`,
        [transferId],
      );
      // pg returns COUNT and SUM(BIGINT) as strings to avoid float loss.
      expect(rows[0]).toEqual({ n: '2', total: '0' });
    });
  });

  it('cannot UPDATE entries (I5: immutable history)', async () => {
    await inRolledBackTx(async () => {
      const { transferId } = await seedTransfer();
      expect(await sqlState(`UPDATE entries SET amount = 1 WHERE transfer_id = $1`, [transferId])).toBe(
        '42501',
      );
    });
  });

  it('cannot DELETE entries (I5: immutable history)', async () => {
    await inRolledBackTx(async () => {
      const { transferId } = await seedTransfer();
      expect(await sqlState(`DELETE FROM entries WHERE transfer_id = $1`, [transferId])).toBe('42501');
    });
  });

  it('cannot overdraw a customer account (I4)', async () => {
    await inRolledBackTx(async () => {
      expect(await sqlState(`INSERT INTO accounts (kind, balance) VALUES ('customer', -1)`)).toBe('23514');
    });
  });

  it('cannot create tables (no DDL for the app role)', async () => {
    expect(await sqlState(`CREATE TABLE should_not_exist (id int)`)).toBe('42501');
  });
});
