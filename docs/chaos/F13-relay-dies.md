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

## Notes

- **The handler works.** When relay-2 dies, its session ends, Postgres frees its partition and membership locks, and the survivors own all 12 within 1–2 s. Sampled every 0.5 s, no partition ever had two owners (A8 = 1).
- **No duplicates.** A SIGKILL between batches leaves nothing published-but-unmarked, so duplicate = 0, which is expected for this scenario.
- **What run 1 taught:** the projector, applying one event per transaction with one offset commit per event, couldn't keep up with ~615 events/s on the dv6. CI's faster runner had hidden it. Fixed in PR #11 (batches, decision 0009): catch-up went from minutes to 0 s.
- The API never noticed the relay dying: all 201s, no retries.

## Fix PR

[#11](https://github.com/BoulosChaaya/idempotent-ledger/pull/11): the projector applies Kafka batches; the audit waits while the projector is catching up.
