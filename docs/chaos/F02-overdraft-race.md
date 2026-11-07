# F2: Concurrent debits on nearly empty accounts

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F2 |
| Handler claimed | Funds check under the row lock + CHECK constraint backstop |
| Invariants / audits | I4, A4 |
| Script | [`scripts/chaos/F02-overdraft-race.sh`](../../scripts/chaos/F02-overdraft-race.sh) |
| Injection | 50 workers, 3 accounts funded with 5,000 cents each. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> How many 409s? Does any customer balance go below 0?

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
