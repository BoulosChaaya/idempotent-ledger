# F12: 50 workers against 2 DB connections

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F12 |
| Handler claimed | Bounded pool → fast 503 + Retry-After; clients retry the same key |
| Invariants / audits | I3, A3 |
| Script | [`scripts/chaos/F12-pool-exhausted.sh`](../../scripts/chaos/F12-pool-exhausted.sh) |
| Injection | API with `DB_POOL_MAX=2`, 50 workers. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> 503s or hangs? Anything doubled? What happens to latency p99?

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
