// Domain errors. The ledger code throws these; it knows nothing about HTTP.
// src/http-error.filter.ts maps each one to a status code.

export type LedgerErrorCode =
  | 'validation_failed' // 400: malformed request
  | 'account_not_found' // 404
  | 'insufficient_funds' // 409: would overdraw a customer account (I4)
  | 'duplicate_idempotency_key' // 409: Phase 1 only; Phase 2 replays the stored response
  | 'retryable'; // 503: pool exhausted, lock timeout, deadlock; safe to retry with the same key

export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}
