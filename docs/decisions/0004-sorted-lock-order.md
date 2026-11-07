# 0004 — Lock accounts one by one, in ascending ID order

- **Choice:** two `SELECT ... FOR UPDATE` statements, lower account ID first, inside the transfer transaction.
- **Alternative:** one `SELECT ... WHERE id IN (a, b) ORDER BY id FOR UPDATE`, or optimistic locking with a version column and retries.
- **Why:** a fixed global lock order makes A→B and B→A wait instead of deadlocking (design.md F1). Separate statements make the order explicit in the code rather than a planner detail. Pessimistic locks suit a hot account better than optimistic retries, which can starve under contention.

Evidence (Nov 7, 2026, local Postgres 17.11): with from→to order, the concurrency test failed with `40P01` deadlocks and `57014` statement timeouts; with sorted order it passed 3/3 runs. The full chaos run (F1) comes in its own PR.

Reference: https://www.postgresql.org/docs/17/explicit-locking.html#LOCKING-DEADLOCKS
