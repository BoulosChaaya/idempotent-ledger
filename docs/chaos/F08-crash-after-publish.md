# F8: A relay publishes, then crashes before marking sent (plan checkpoint)

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F8 |
| Handler claimed | Consumer applies only last_seq + 1 (duplicates dropped) |
| Invariants / audits | I6 |
| Script | [`scripts/chaos/F08-crash-after-publish.sh`](../../scripts/chaos/F08-crash-after-publish.sh) |
| Injection | relay-2 runs with `CHAOS_CRASH_AFTER_PUBLISH=5` and exits after its 5th batch. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> What happens downstream to the batch that was published but not marked?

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
