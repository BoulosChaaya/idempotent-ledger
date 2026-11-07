# F6: The API is SIGKILLed mid-transaction under load

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F6 |
| Handler claimed | Postgres rolls back open transactions; clients retry the same key |
| Invariants / audits | I1, I2, I3 |
| Script | [`scripts/chaos/F06-api-killed.sh`](../../scripts/chaos/F06-api-killed.sh) |
| Injection | `docker compose kill api` at t=20 s, restarted at t=30 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

What do clients see? Any half-written transfer? Any key applied twice?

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

## Notes (anything unexpected, and what it taught)

## Fix PR (if the audit failed)
