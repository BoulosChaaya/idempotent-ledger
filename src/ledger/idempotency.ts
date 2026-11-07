import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { LedgerError } from './errors.js';

// The response a request produced, stored with its key so a retry can
// replay it byte for byte (design.md §4 steps 1 and 6).
export interface StoredResponse {
  status: number;
  body: unknown;
}

export type ClaimResult = { kind: 'claimed' } | { kind: 'replay'; response: StoredResponse };

// SHA-256 over a canonical form of the request: the operation name plus the
// fields in a fixed order, numbers as decimal strings. Same request → same
// bytes → same hash, regardless of JSON key order or whitespace (F5).
export function fingerprint(operation: string, fields: Record<string, bigint | string>): Buffer {
  const canonical = JSON.stringify([
    operation,
    ...Object.keys(fields)
      .sort()
      .map((k) => [k, String(fields[k])]),
  ]);
  return createHash('sha256').update(canonical).digest();
}

// Step 1: claim the key inside the caller's transaction.
//
// INSERT ... ON CONFLICT DO NOTHING does the concurrency work (F4):
// - no row with this key → our insert wins, we own the key until COMMIT
// - another transaction is inserting the same key right now → Postgres makes
//   us WAIT on the unique index until it commits or rolls back
//     - it committed  → conflict, we read its stored response and replay it
//     - it rolled back → our insert succeeds and we own the key
// - the key was committed earlier → conflict, replay (F3)
//
// Claiming the key happens before any account lock, so two requests with the
// same key queue on the key and never hold account locks while waiting.
export async function claimKey(tx: PoolClient, key: string, print: Buffer): Promise<ClaimResult> {
  const inserted = await tx.query(
    `INSERT INTO idempotency_keys (key, fingerprint) VALUES ($1, $2)
     ON CONFLICT (key) DO NOTHING RETURNING key`,
    [key, print],
  );
  if (inserted.rowCount === 1) return { kind: 'claimed' };

  // READ COMMITTED gives each statement a fresh snapshot, so this sees the
  // row the other transaction just committed.
  const { rows } = await tx.query<{ fingerprint: Buffer; status_code: number | null; response_body: unknown }>(
    `SELECT fingerprint, status_code, response_body FROM idempotency_keys WHERE key = $1`,
    [key],
  );
  const existing = rows[0];
  if (!existing) {
    // The conflicting row vanished between the two statements. Keys are never
    // deleted in this project, so this means something is wrong: don't guess.
    throw new LedgerError('retryable', 'idempotency key state changed, retry');
  }
  if (!existing.fingerprint.equals(print)) {
    throw new LedgerError(
      'idempotency_key_reused',
      'this Idempotency-Key was already used with a different request',
    );
  }
  if (existing.status_code === null) {
    // Impossible while claim and store share one transaction; kept as a
    // guard so a future change can't silently replay an empty response.
    throw new LedgerError('retryable', 'original request still in progress, retry');
  }
  return { kind: 'replay', response: { status: existing.status_code, body: existing.response_body } };
}

// Step 6: record the outcome against the key, in the same transaction as the
// ledger writes. Both commit together or neither does.
export async function storeResponse(tx: PoolClient, key: string, response: StoredResponse): Promise<void> {
  await tx.query(`UPDATE idempotency_keys SET status_code = $2, response_body = $3 WHERE key = $1`, [
    key,
    response.status,
    JSON.stringify(response.body),
  ]);
}
