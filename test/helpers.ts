import pg from 'pg';
import { LedgerService, type Transfer, type TransferCommand } from '../src/ledger/ledger.service.js';
import { DB_SESSION_TIMEOUTS } from '../src/db/session-timeouts.js';

export function testPool(max = 10): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL must point at the ledger DB as ledger_app');
  // Same timeouts as the app (src/db/db.module.ts), so tests see real behaviour.
  return new pg.Pool({ connectionString, max, connectionTimeoutMillis: 2_000, ...DB_SESSION_TIMEOUTS });
}

export const newKey = (): string => `test-${crypto.randomUUID()}`;

// A funded customer account: money enters the ledger from a system account,
// through a normal transfer, so I1 (sum = 0) holds for test data too.
export async function fundedCustomer(ledger: LedgerService, cents: bigint): Promise<{ id: bigint; source: bigint }> {
  const source = BigInt((await ledger.createAccount('system')).id);
  const id = BigInt((await ledger.createAccount('customer')).id);
  if (cents > 0n) {
    await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: source, toAccountId: id, amount: cents });
  }
  return { id, source };
}

// Runs a transfer that must succeed with 201 and returns the transfer body.
export async function transferOk(ledger: LedgerService, cmd: TransferCommand): Promise<Transfer> {
  const outcome = await ledger.transfer(cmd);
  if (outcome.status !== 201) {
    throw new Error(`expected 201, got ${outcome.status}: ${JSON.stringify(outcome.body)}`);
  }
  return outcome.body as Transfer;
}

export async function transfersWithKey(pool: pg.Pool, key: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM transfers WHERE idempotency_key = $1`, [
    key,
  ]);
  return Number(rows[0]!.n);
}

export async function deadlockCount(pool: pg.Pool): Promise<bigint> {
  const { rows } = await pool.query<{ deadlocks: string }>(
    `SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()`,
  );
  return BigInt(rows[0]!.deadlocks);
}
