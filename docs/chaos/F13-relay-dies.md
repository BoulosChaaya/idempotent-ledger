# F13: A relay dies

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F13 |
| Handler claimed | Session ends → locks freed → survivors rebalance |
| Invariants / audits | I6, A8 |
| Script | [`scripts/chaos/F13-relay-dies.sh`](../../scripts/chaos/F13-relay-dies.sh) |
| Injection | `docker compose kill relay-2` at t=20 s, back at t=40 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

How long until its partitions are owned again? Any partition with two owners?

## Actual

Two runs on the dv6, Nov 8, 2026. The first found a projector throughput problem; the second ran on the fix.

### Run 1: `F13relaydies-20261108-031647` (before PR #11)

```
-- t=20s  relay-2 killed
ok: survivors own all 12 (2 relays) (2s)
takeover took 2s
-- t=40s
ok: 3 relays again (2s)

keys sent 18433, final {"201":18433}, retries {}
replays checked 1854, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 142 / p95 205 / p99 255 / max 391

FAIL  A5   accounts where projection last_seq ≠ ledger entry_seq: expected 0, got 20
FAIL  A5b  entries applied by the projector: expected 36906, got 35999
FAIL  A7   accounts where projected balance ≠ ledger balance: expected 0, got 20
(every other check PASS: A1 A2 A3 = 18433, A3b, I3, A4, A6 = 0, A8 = 1, OB = 0, BM = 0, RJ = 0)
projector applied 36362 (still rising during the audit), duplicate 0, early 0
outbox lag ms: p50 65 / p95 121 / max 752
```

The audit was rerun a few minutes later on the same stack: **every check PASS**, with projector applied = 36906 = entries and 0 errors in the projector log. So this was lag, not loss.

### Run 2: `F13relaydies-20261108-034915` (after PR #11)

```
-- t=20s  relay-2 killed
ok: survivors own all 12 (2 relays) (1s)
takeover took 1s
-- t=40s
ok: 3 relays again (2s)

keys sent 17125, final {"201":17125}, retries {}
replays checked 1719, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 153 / p95 218 / p99 261 / max 407

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 17125)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 34290)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 34290, duplicate 0, early 0
outbox lag ms: p50 65 / p95 123 / max 773
AUDIT PASSED
```

### Run 3: `F13relaydies-20261109-213034` (observed, Phase 5)

The same scenario with `OBSERVE=1`, the whole Phase 5 stack running beside it: monitor, Prometheus, Grafana, Jaeger, the operator page, and 5% of transfers traced.

```
keys sent 12274, final {"201":12274}, retries {}
replays checked 1187, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 208 / p95 355 / p99 440 / max 730

caught up 0s after the load ended (consumer lag drain time)
PASS  A1 A2 A3 (= 12274) A3b (= 20) I3 A4 A5 A5b (= 24588) A6 A7 A8 (= 1) OB BM RJ
projector applied 24588, duplicate 0, early 0
outbox lag ms: p50 77 / p95 162 / max 910
AUDIT PASSED

alerts that fired during the load (Prometheus): TargetDown
```

**What the dashboards showed** (Grafana, last 15 minutes):
- **Partitions owned per relay:** three lines at 4. Two stepped to 6 when relay-2 was killed and back to 4 when it returned.
- **Outbox:** unsent rows peaked around 25 per partition; the oldest unsent row peaked around 400 ms. Both back to 0 within the load.
- **Write → projected:** p50 ~250 ms and p95 ~450 ms under load.
- **DB pool:** waiting = 40, total = 10, max = 10 for the whole load. Every worker beyond the pool's 10 connections waited for one.
- **HTTP errors:** none. The correctness row stayed green throughout.
- **Alerts:** the only one that fired was `TargetDown` for the killed relay, which is exactly the signal this scenario should raise.

**Compared with run 2** (same machine, no observability stack):

| | Run 2 | Run 3, observed |
|---|---|---|
| Transfers in the load window | 17,125 | 12,274 (−28%) |
| Latency p50 / p95 / p99 | 153 / 218 / 261 ms | 208 / 355 / 440 ms |
| Outbox lag p95 / max | 123 / 773 ms | 162 / 910 ms |

One observed run, so this isn't a precise overhead figure. The two unobserved runs differed by 7% in throughput; this gap is four times that. On the dv6, running the full observability stack beside the load costs roughly a quarter of the throughput, which is why `OBSERVE` is off by default.

## Notes

- **The handler works.** When relay-2 dies, its session ends, Postgres frees its partition and membership locks, and the survivors own all 12 within 1–2 s. Sampled every 0.5 s, no partition ever had two owners (A8 = 1).
- **No duplicates.** A SIGKILL between batches leaves nothing published-but-unmarked, so duplicate = 0, which is expected for this scenario.
- **What run 1 taught:** the projector, applying one event per transaction with one offset commit per event, couldn't keep up with ~615 events/s on the dv6. CI's faster runner had hidden it. Fixed in PR #11 (batches, decision 0009): catch-up went from minutes to 0 s.
- The API never noticed the relay dying: all 201s, no retries.
- **Run 3 explains the client latency.** A traced transfer's whole transaction takes about 20 ms on the dv6 (laptop session 2, step 1.8), yet the load's p50 is 208 ms. The DB pool panel shows why: 50 workers share 10 connections, so 40 are always waiting. The latency is queueing for a connection, the bounded-pool behaviour F12 designs for, not slow SQL.

## Fix PR

[#11](https://github.com/BoulosChaaya/idempotent-ledger/pull/11): the projector applies Kafka batches; the audit waits while the projector is catching up.
