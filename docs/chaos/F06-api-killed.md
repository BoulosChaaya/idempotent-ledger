# F6: The API is SIGKILLed mid-transaction under load

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F6 |
| Handler claimed | Postgres rolls back open transactions; clients retry the same key |
| Invariants / audits | I1, I2, I3 |
| Script | [`scripts/chaos/F06-api-killed.sh`](../../scripts/chaos/F06-api-killed.sh) |
| Injection | `docker compose kill api` at t=20 s, restarted at t=30 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

What do clients see? Any half-written transfer? Any key applied twice?

## Actual

`F06apikilled-20261108-043356`, dv6, Nov 8, 2026. 50 workers, 60 s; the API SIGKILLed at t=20 s and restarted at t=30 s.

```
-- t=20s  docker compose kill api
-- t=30s  docker compose up -d api
ok: api healthy again (2s)

keys sent 12726, final {"201":12726}, retries {"network":843,"timeout":12}
replays checked 1310, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 161 / p95 226 / p99 274 / max 484

caught up 1s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 12726)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 25492)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
outbox lag ms: p50 62 / p95 117 / max 397
AUDIT PASSED
```

## Notes

- **843 network errors + 12 timeouts** while the API was dead. Some of those requests had transactions open inside Postgres when the process died.
- **No half-written transfer (A2):** Postgres rolled back every open transaction when the API's connections dropped. A transfer, its entries, its events and its key commit together or not at all (design §4).
- **No double apply (A3: 12,726 = 12,726):** a request that committed just before the kill was replayed on retry; one that didn't commit was applied by the retry. The client can't tell which, and doesn't need to.
- The API came back healthy 2 s after restart; the relays and projector never stopped.

## Fix PR

None needed.
