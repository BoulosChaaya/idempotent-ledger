import type { Pool, PoolClient } from 'pg';
import { LedgerError } from '../ledger/errors.js';

// SQLSTATEs that mean "nothing was committed, the same request can be
// retried". Postgres error codes: https://www.postgresql.org/docs/17/errcodes-appendix.html
const RETRYABLE_SQLSTATES = new Set([
  '40P01', // deadlock_detected (should not happen with sorted locks: I7)
  '40001', // serialization_failure
  '55P03', // lock_not_available
  '57014', // query_canceled (statement_timeout)
]);

function isPoolTimeout(err: unknown): boolean {
  // pg's Pool throws a plain Error (no SQLSTATE) when connectionTimeoutMillis
  // passes with every connection busy (design.md F12).
  return err instanceof Error && /timeout exceeded when trying to connect/i.test(err.message);
}

// Runs fn inside BEGIN/COMMIT on one pooled connection.
// Any throw rolls back, so a transfer is all-or-nothing (design.md §4).
export async function withTransaction<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    // Failing to get a connection (pool exhausted, Postgres down or restarting)
    // happens before BEGIN, so nothing was written: always safe to retry.
    // Errors AFTER this point are not mapped wholesale: a connection lost during
    // COMMIT may or may not have committed, which is what idempotency keys are for.
    const reason = isPoolTimeout(err) ? 'database busy' : 'database unavailable';
    throw new LedgerError('retryable', `${reason}, retry with the same key`);
  }

  let releaseWith: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // The connection is in an unknown state; destroy it instead of
      // returning it to the pool.
      releaseWith = rollbackErr as Error;
    }
    const code = (err as { code?: string }).code;
    if (code !== undefined && RETRYABLE_SQLSTATES.has(code)) {
      throw new LedgerError('retryable', 'transient database conflict, retry with the same key', { sqlstate: code });
    }
    throw err;
  } finally {
    client.release(releaseWith);
  }
}
