# F8: A relay publishes, then crashes before marking sent (plan checkpoint)

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F8 |
| Handler claimed | Consumer applies only last_seq + 1 (duplicates dropped) |
| Invariants / audits | I6 |
| Script | [`scripts/chaos/F08-crash-after-publish.sh`](../../scripts/chaos/F08-crash-after-publish.sh) |
| Injection | relay-2 runs with `CHAOS_CRASH_AFTER_PUBLISH=5` and exits after its 5th batch. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

What happens downstream to the batch that was published but not marked?

## Actual

`F08crashafterpublish-20261108-033610`, dv6, Nov 8, 2026 (before PR #11; the first audit passed).

```
ok: relay-2 crashed after publishing (CHAOS_CRASH_AFTER_PUBLISH)
-- t=0s relay-2 exited between publish and mark
-- t=25s
ok: 3 relays again (1s)

keys sent 13554, final {"201":13554}, retries {}
replays checked 1343, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 145 / p95 212 / p99 258 / max 394

PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 13554)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 27148)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 27148, duplicate 1, early 0
outbox lag ms: p50 67 / p95 125 / max 1047
AUDIT PASSED
```

## Notes

- **The plan's checkpoint, answered with evidence.** relay-2 published a batch and died before marking it. The batch's partition passed to a survivor, which published it again. Downstream, the projector counted that copy as a **duplicate (1)** and applied every entry exactly once (A5, A5b, A7).
- **Weak spot in the scenario, not in the ledger:** the crash hit relay-2's 5th batch at t=0 s, before load started, while it was draining funding events, so the crashed batch held **one** event. A stronger run crashes mid-load on a full batch. The improvement is to count events published instead of batches; tracked as a harness follow-up.
- The API was unaffected: all 201s, no retries.

## Fix PR

None needed. Harness follow-up: trigger the crash by event count, so it lands on a full batch under load.
