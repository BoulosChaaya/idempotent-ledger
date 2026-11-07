# F9: Redpanda restarts under load

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F9 |
| Handler claimed | Relay retries with backoff; nothing marked until acked |
| Invariants / audits | I6, A5, A7 |
| Script | [`scripts/chaos/F09-redpanda-restart.sh`](../../scripts/chaos/F09-redpanda-restart.sh) |
| Injection | `docker compose stop redpanda` at t=20 s, `start` at t=40 s (longer than the producer's 10 s timeout). |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Do API transfers fail? Is anything lost or doubled downstream? How long do relays need to recover?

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
