# F10: NOTIFY never reaches the relays

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F10 |
| Handler claimed | 1 s polling fallback |
| Invariants / audits | I6 |
| Script | [`scripts/chaos/F10-missed-notify.sh`](../../scripts/chaos/F10-missed-notify.sh) |
| Injection | Relays run with `CHAOS_NO_LISTEN=1`. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Does everything still arrive? Outbox lag p50 compared with a normal run?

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
