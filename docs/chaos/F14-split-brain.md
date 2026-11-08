# F14: A relay's DB session is cut while its process keeps publishing

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F14 |
| Handler claimed | Marks only on the lock-holding session; consumer seq rule |
| Invariants / audits | I6, A5, A7, A8 |
| Script | [`scripts/chaos/F14-split-brain.sh`](../../scripts/chaos/F14-split-brain.sh) |
| Injection | relay-2's backend is terminated every 2 s, for 40 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Duplicates and early events counted? Any wrong projected balance?

## Actual

`F14splitbrain-20261108-034224`, dv6, Nov 8, 2026 (the first audit passed).

```
-- t=10s  start: pg_terminate_backend(relay-2's session) every 2 s, 20 times
-- t=57s  cuts done

keys sent 17597, final {"201":17597}, retries {}
replays checked 1744, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 148 / p95 217 / p99 263 / max 410

PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 17597)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 35234)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 35234, duplicate 34, early 0
outbox lag ms: p50 62 / p95 123 / max 1142
AUDIT PASSED
relay-2 session_lost lines: 20
```

## Notes

- **20 cuts, 20 `session_lost`.** Every time, relay-2's process kept running while Postgres ended its session: the closest one machine gets to a network cut.
- **Fencing held.** Batches that relay-2 had published but not yet marked were republished by the next owner. The projector saw **34 duplicates** and dropped them, and still applied every entry exactly once and in order (A5, A5b, A7). Never two owners per partition (A8 = 1).
- **0 early events:** in these runs the zombie's late copies never landed ahead of a missing event. The early path is covered by the rule tests (`e1 e3 e2 e3`), not observed here.
- The API was unaffected: all 201s, no retries.

## Fix PR

None needed.
