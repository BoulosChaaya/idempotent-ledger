# F13: A relay dies

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F13 |
| Handler claimed | Session ends → locks freed → survivors rebalance |
| Invariants / audits | I6, A8 |
| Script | [`scripts/chaos/F13-relay-dies.sh`](../../scripts/chaos/F13-relay-dies.sh) |
| Injection | `docker compose kill relay-2` at t=20 s, back at t=40 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> How long until its partitions are owned again? Any partition with two owners?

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
