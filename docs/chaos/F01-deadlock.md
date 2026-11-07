# F1: Opposite-direction transfers lock the same two accounts

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F1 |
| Handler claimed | Lock both accounts in ascending ID order (decision 0004) |
| Invariants / audits | I7, A6 |
| Script | [`scripts/chaos/F01-deadlock.sh`](../../scripts/chaos/F01-deadlock.sh) |
| Injection | Phase A runs the API with `CHAOS_LOCK_ORDER=from_to`, 20 workers on only 2 accounts. Phase B repeats it with sorted locks. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> What happens to deadlocks, throughput, latency and correctness in phase A? And in phase B?

_Boulos's prediction:_

## Actual

_Date:_ · _Run ID:_

_Audit output:_

```
(paste audit.txt)
```

_Load summary:_

```
(paste the load summary)
```

## Gap between predicted and actual (the lesson)

## Fix PR (if the audit failed)
