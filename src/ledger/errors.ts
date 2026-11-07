// Domain errors. The ledger code throws these; it knows nothing about HTTP.
// src/http-error.filter.ts maps each one to a status code.
//
// Only errors where NOTHING is recorded are thrown. Business outcomes that
// are recorded against an idempotency key (insufficient funds, unknown
// account) are returned as a stored response instead (see idempotency.ts),
// so a retry gets the same answer.

export type LedgerErrorCode =
  | 'validation_failed' // 400: malformed request, never reaches the database
  | 'account_not_found' // 404: GET /accounts/:id
  | 'idempotency_key_reused' // 422: same key, different payload (F5)
  | 'retryable'; // 503: nothing was written; retry with the same key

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
