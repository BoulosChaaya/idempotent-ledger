# F15: Relays join, leave and rejoin under load

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F15 |
| Handler claimed | Fair-share rebalance; advisory locks are exclusive |
| Invariants / audits | A8 |
| Script | [`scripts/chaos/F15-join-rejoin.sh`](../../scripts/chaos/F15-join-rejoin.sh) |
| Injection | Relays go 1 → 2 → 3, relay-1 is killed, then relay-1 comes back. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> Does ownership converge each time? Max owners per partition?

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
