# F9: Redpanda restarts under load

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F9 |
| Handler claimed | Relay retries with backoff; nothing marked until acked |
| Invariants / audits | I6, A5, A7 |
| Script | [`scripts/chaos/F09-redpanda-restart.sh`](../../scripts/chaos/F09-redpanda-restart.sh) |
| Injection | `docker compose restart redpanda` at t=20 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> Do API transfers fail? Is anything lost or doubled downstream? How long do relays need to recover?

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
