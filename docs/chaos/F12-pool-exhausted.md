# F12: 50 workers against 2 DB connections

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F12 |
| Handler claimed | Bounded pool → fast 503 + Retry-After; clients retry the same key |
| Invariants / audits | I3, A3 |
| Script | [`scripts/chaos/F12-pool-exhausted.sh`](../../scripts/chaos/F12-pool-exhausted.sh) |
| Injection | API with `DB_POOL_MAX=2`, 50 workers. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

503s or hangs? Anything doubled? What happens to latency p99?

## Actual

`F12poolexhausted-20261108-043521`, dv6, Nov 8, 2026. 50 workers, 30 s, API with `DB_POOL_MAX=2`.

```
keys sent 5503, final {"201":5503}, retries {}
replays checked 543, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 244 / p95 312 / p99 358 / max 403

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 5503)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 11046)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
outbox lag ms: p50 29 / p95 51 / max 111
AUDIT PASSED
Expected evidence: retries {"503": N} with N > 0  →  got retries {} (0 × 503)
```

## Notes

- **The audit passed, but this run did not exercise the handler.** No request waited for a connection longer than the pool's 2 s acquire timeout (`connectionTimeoutMillis`), so the fast-503 path never ran.
- **What it did show:** the bounded pool throttles instead of failing. p50 rose from about 150 ms to 244 ms and throughput dropped to 5,503 transfers in 30 s; nothing hung or errored.
- **Verdict: not yet proven.** The 503 + `Retry-After` path (design F12) needs a run where the queue wait actually exceeds the acquire timeout.

## Fix PR

Harness fix: make the acquire timeout configurable (`DB_POOL_ACQUIRE_TIMEOUT_MS`), and have F12 set it low enough that queued requests hit it. Then rerun F12.
