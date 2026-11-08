# F11: The projector crashes between applying and committing its offset

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F11 |
| Handler claimed | Seq check turns redelivery into duplicates; offset committed after the DB commit |
| Invariants / audits | I6, A5, A7 |
| Script | [`scripts/chaos/F11-projector-killed.sh`](../../scripts/chaos/F11-projector-killed.sh) |
| Injection | `docker compose kill projector` at t=20 s, restarted at t=35 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Duplicates counted after the restart? Is the projection exact?

## Actual

`F11projectorkilled-20261108-041303`, dv6, Nov 8, 2026 (batched projector, after PR #11; the first audit passed).

```
-- t=20s  docker compose kill projector
-- t=35s  docker compose up -d projector

keys sent 19269, final {"201":19269}, retries {}
replays checked 1924, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 136 / p95 204 / p99 247 / max 388

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 19269)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 38578)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 38578, duplicate 2, early 0
outbox lag ms: p50 56 / p95 107 / max 292
AUDIT PASSED
```

## Notes

- **Offset-after-commit, shown working:** the projector was SIGKILLed after committing a batch to Postgres but before committing its Kafka offset. On restart Kafka redelivered that batch, and the seq rule counted its **2 events as duplicates**, applying nothing twice (A5, A5b, A7).
- **Catch-up:** about 15 s of events (~9,000) accumulated in Redpanda while the projector was down; it was caught up before the load ended (0 s after). Before PR #11's batching this would have taken minutes on the dv6.
- Outbox lag is unaffected (max 292 ms): relays and the projector are decoupled by Redpanda.

## Fix PR

None needed.
