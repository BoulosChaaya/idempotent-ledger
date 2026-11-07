import pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';

export function testPool(max = 10): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL must point at the ledger DB as ledger_app');
  // Same timeouts as the app (src/db/db.module.ts), so tests see real behaviour.
  return new pg.Pool({ connectionString, max, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
}

export const newKey = (): string => `test-${crypto.randomUUID()}`;

// A funded customer account: money enters the ledger from a system account,
// through a normal transfer, so I1 (sum = 0) holds for test data too.
export async function fundedCustomer(ledger: LedgerService, cents: bigint): Promise<{ id: bigint; source: bigint }> {
  const source = BigInt((await ledger.createAccount('system')).id);
  const id = BigInt((await ledger.createAccount('customer')).id);
  if (cents > 0n) {
    await ledger.transfer({ idempotencyKey: newKey(), fromAccountId: source, toAccountId: id, amount: cents });
  }
  return { id, source };
}

export async function deadlockCount(pool: pg.Pool): Promise<bigint> {
  const { rows } = await pool.query<{ deadlocks: string }>(
    `SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()`,
  );
  return BigInt(rows[0]!.deadlocks);
}
