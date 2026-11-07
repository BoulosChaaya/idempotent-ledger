# F16: A relay freezes with its connection still open

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F16 |
| Handler claimed | idle_session_timeout = 15 s on the relay role |
| Invariants / audits | I6, A8 |
| Script | [`scripts/chaos/F16-relay-frozen.sh`](../../scripts/chaos/F16-relay-frozen.sh) |
| Injection | `docker compose pause relay-2` at t=15 s, unpaused at t=45 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> How long until its partitions move? What does relay-2 do after unpause?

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
