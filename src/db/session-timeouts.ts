// Per-session limits for the API's database connections, set as startup
// parameters on every pooled connection (pg 8.23: ClientConfig.statement_timeout
// and lock_timeout). Shared with the tests, so they see the API's real limits.
//
// statement_timeout: no single statement may run longer than 5 s, whatever
// it's doing.
//
// lock_timeout: no statement may wait longer than 1 s for a lock. A transfer
// holds its two account rows for milliseconds, so a wait that long means
// something else is holding the row: a forgotten transaction (game day 2,
// round 5), a long migration. Without it, each such wait held a pooled
// connection for the full 5 s, and clients retrying with the same key piled
// up behind the lock. With it, the wait ends as SQLSTATE 55P03, which
// withTransaction() already maps to a retryable 503: nothing was written,
// and the connection goes back to the pool.
export const DB_SESSION_TIMEOUTS = {
  statement_timeout: 5_000,
  lock_timeout: 1_000,
} as const;
