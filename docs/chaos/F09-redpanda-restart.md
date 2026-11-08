# F9: Redpanda restarts under load

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F9 |
| Handler claimed | Relay retries with backoff; nothing marked until acked |
| Invariants / audits | I6, A5, A7 |
| Script | [`scripts/chaos/F09-redpanda-restart.sh`](../../scripts/chaos/F09-redpanda-restart.sh) |
| Injection | `docker compose stop redpanda` at t=20 s, `start` at t=40 s (longer than the producer's 10 s timeout). |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Do API transfers fail? Is anything lost or doubled downstream? How long do relays need to recover?

## Actual

`F09redpandarestart-20261108-032839`, dv6, Nov 8, 2026 (before PR #11).

```
-- t=20s  docker compose stop redpanda
-- t=40s  docker compose start redpanda
ok: redpanda healthy again (6s)

keys sent 18974, final {"201":18974}, retries {}
replays checked 1878, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 137 / p95 205 / p99 258 / max 428
```

First audit: A5 / A5b / A7 failed mid-catch-up (36219 of 37988 applied, still rising), the same projector lag as F13 run 1. Every other check passed. The rerun on the same stack:

```
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 18974)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 37988)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 37988, duplicate 0, early 0
outbox lag ms: p50 94 / p95 18970 / max 21593
publish_failed log lines: 6
AUDIT PASSED
```

## Notes

- **The relay's failure path really ran:** `publish_failed` = 6. Sends failed after the producer's 10 s timeout, nothing was marked sent, and the relays backed off and republished once Redpanda was back.
- **Writes don't depend on Kafka.** The API kept answering 201 for the whole outage, with no retries and a p99 within 3 ms of the no-fault F13 run. Events waited in Postgres.
- **Outbox lag p95 ≈ 19 s and max ≈ 21.6 s are the outage:** 20 s down plus restart. That's the cost of a broker outage here: delay, never loss.
- 0 duplicates: a failed send marks nothing, and acked batches were marked before the outage.
- In CI (on PR #11, fixed projector), the same scenario caught up 1 s after the load ended and passed on the first audit, again with `publish_failed` = 6.

## Fix PR

Same projector lag as F13 run 1, fixed in [#11](https://github.com/BoulosChaaya/idempotent-ledger/pull/11). Nothing specific to Redpanda needed fixing.
