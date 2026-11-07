# F14: A relay's DB session is cut while its process keeps publishing

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F14 |
| Handler claimed | Marks only on the lock-holding session; consumer seq rule |
| Invariants / audits | I6, A5, A7, A8 |
| Script | [`scripts/chaos/F14-split-brain.sh`](../../scripts/chaos/F14-split-brain.sh) |
| Injection | relay-2's backend is terminated every 2 s, for 40 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> Duplicates and early events counted? Any wrong projected balance?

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
