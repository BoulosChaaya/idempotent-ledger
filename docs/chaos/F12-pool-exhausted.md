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

Two runs on the dv6, Nov 8, 2026. The first passed its audit without exercising the handler; the harness was fixed (PR #28) and the scenario rerun.

### Run 1 (before the fix): handler not exercised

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

### Run 2 (after PR #28): `F12poolexhausted-20261108-044933`

API with `DB_POOL_MAX=2` and `DB_POOL_ACQUIRE_TIMEOUT_MS=100`, 50 workers, 30 s.

```
keys sent 5469, final {"201":5469}, retries {"503":4361}
replays checked 571, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 105 / p95 116 / p99 124 / max 191

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 5469)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 10978)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 10978, duplicate 0, early 0
outbox lag ms: p50 29 / p95 51 / max 152
AUDIT PASSED
503 retries seen by clients: 4361 (must be > 0, or this run didn't exercise the handler)
```

## Notes

- **Run 2 proves the handler:** 4,361 times both DB connections were busy for more than 100 ms. The API answered a **fast 503 + Retry-After** without writing anything, and the client retried with the same key. Result: **5,469 keys with 201 = 5,469 transfers** (A3), with no double apply and no lost transfer.
- **Fail-fast is visible in the latency:** p50 105 ms and max 191 ms in run 2, against p50 244 ms in run 1. In run 1 requests queued inside the API for a connection; in run 2 they got a quick answer and waited on the client side instead.
- **Throughput barely changed** (5,469 vs 5,503 in 30 s). Two connections are the real ceiling either way; failing fast moves where the waiting happens and bounds it. It doesn't create capacity.
- **Why run 1 didn't count:** with a 2 s acquire timeout, no request ever queued that long, so the 503 path never ran. A chaos scenario has to show the failure actually happened, so F12 now fails itself if clients saw no 503s.
- The deterministic version of this check is `test/pool-exhausted.test.ts`: a 1-connection pool held busy → 503 + `Retry-After: 1` in under 1 s, then the same key applies once.

## Fix PR

[#28](https://github.com/BoulosChaaya/idempotent-ledger/pull/28): the acquire timeout is configurable, and F12 must see 503s. This fixed the scenario's strength; the ledger needed no change.
