# GD2-R5: a forgotten transaction holds a lock

| | |
|---|---|
| Game | `gameday-20261111-022710`, round 5 ([guide](../gameday/round-5.md)) |
| Fault | A `psql` session opens a transaction, locks one of the load's accounts (`SELECT … FOR UPDATE`) and stays idle, at 00:37:02Z |
| Fault held | ~4 min 45 s (session ended 00:41:46.9Z) |
| Impact | **Writes nearly stopped, and no alert fired.** Transfers touching the locked account waited 5 s and timed out. Retrying clients piled up on it, and each was stuck on the one transfer it kept retrying. 374 statements were cancelled and 381 client attempts timed out. Nothing was lost: every retried transfer finally ended `201`, applied once. |
| Machine | HP dv6, Docker Compose (laptop numbers) |

## Timeline (UTC)

| Time | Event | Source |
|---|---|---|
| 00:37:02 | the `psql` session takes the lock and goes idle in its transaction | `break 5` |
| 00:37:18 (+16 s) | NOT green: `longest open transaction: 15s (want under 10s)`. **The only detection.** | round watcher |
| 00:37 to 00:41 | 374 `canceling statement due to statement timeout` | postgres log |
| 00:37 to 00:41 | clients time out after 2 s and retry with the same key: `retries {"timeout":381}` | load |
| during | no alert fires. The operator page stays green. | game's alert list |
| 00:41:41 | transfers start, and wait on the locked row | outbox `created_at` |
| 00:41:46.911 | `pg_terminate_backend(7104)`: `FATAL: terminating connection due to administrator command` | postgres log |
| 00:41:46–47 | the waiting transfers get the row and commit, and the relays publish them within milliseconds | outbox `sent_at` |
| 00:41:51 | green again, **about 4 s after the fix** | round watcher |

## How it was noticed

Only through the game's own green check: its open-transaction line turned `NO` at 16 s (a 10 s threshold plus the 5 s check interval). Nothing in the system's monitoring noticed anything:
- **No alert fired.** No rule looks at locks, long transactions, or created transfers dropping.
- **The API's metrics showed nothing.** The API records a request when its response finishes sending. The 503s it produced after 5 s went to clients that had hung up at 2 s, so none were counted: 0 retryable and 0 5xx, measured in CI.

## How it was confirmed

- **The database's own view:**
  - `pg_stat_activity` shows the `psql` session `idle in transaction` for minutes, with API sessions waiting on `Lock` behind it.
  - `pg_blocking_pids` leads every waiting session back to that one pid.
- **The Postgres log:** 374 statement timeouts, and the end of session 7104 when it was terminated.
- **Jaeger** (checked during the round; measured in CI): the API's traces with errors show the `FOR UPDATE` span cut off by the statement timeout after about 5 s.
- **The fix confirms the cause.** Ending the one session made everything green within 4 s.

## What went well

- **Correctness held under a stall nobody was alerted to.** Idempotency keys made the clients' retries safe: 381 timed-out attempts, 0 duplicates, and every transfer applied once (A3, A5b).
- `statement_timeout` (5 s) kept any single request from waiting forever, and the API turned the cancellation into a retryable 503 rather than an error.
- The fix was surgical: one session ended, nothing restarted.

## What to improve

- **No alert for writes stalled behind a lock.** ([fix 7](README.md#fix-list-both-games))
- **Requests whose client hung up first aren't counted.** ([fix 8](README.md#fix-list-both-games))
- **A lock wait holds a pool connection for the full 5 s.** ([fix 9](README.md#fix-list-both-games))
- **Outbox lag includes the transaction's own lock wait.** The game's max outbox lag (5.7 s) came from transfers that started at 00:41:41 and waited for this lock before committing. ([fix 11](README.md#fix-list-both-games))
