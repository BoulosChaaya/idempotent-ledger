# F5: The same key is reused with a different amount

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F5 |
| Handler claimed | SHA-256 fingerprint mismatch → 422 |
| Invariants / audits | I3 |
| Script | [`scripts/chaos/F05-key-reuse.sh`](../../scripts/chaos/F05-key-reuse.sh) |
| Injection | curl: 100 cents, then 999 cents with the same key. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> Status of the second call? Final balance?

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
