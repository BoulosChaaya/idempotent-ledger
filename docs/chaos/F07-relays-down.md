# F7: All relays are down while transfers continue

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F7 |
| Handler claimed | Events wait in the outbox and drain after restart |
| Invariants / audits | I6, A5, A7 |
| Script | [`scripts/chaos/F07-relays-down.sh`](../../scripts/chaos/F07-relays-down.sh) |
| Injection | Kill all 3 relays at t=15 s, start them at t=40 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> Do transfers keep succeeding? What happens to the outbox lag max? Does anything go missing?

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
