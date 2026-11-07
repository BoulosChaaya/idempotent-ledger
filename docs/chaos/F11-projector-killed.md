# F11: The projector crashes between applying and committing its offset

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F11 |
| Handler claimed | Seq check turns redelivery into duplicates; offset committed after the DB commit |
| Invariants / audits | I6, A5, A7 |
| Script | [`scripts/chaos/F11-projector-killed.sh`](../../scripts/chaos/F11-projector-killed.sh) |
| Injection | `docker compose kill projector` at t=20 s, restarted at t=35 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> Duplicates counted after the restart? Is the projection exact?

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
