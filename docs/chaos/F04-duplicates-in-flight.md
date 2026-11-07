# F4: The same request arrives 5 times at once

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F4 |
| Handler claimed | Unique-index wait on idempotency_keys, then replay |
| Invariants / audits | I3, A3 |
| Script | [`scripts/chaos/F04-duplicates-in-flight.sh`](../../scripts/chaos/F04-duplicates-in-flight.sh) |
| Injection | Every new transfer is sent 5 times concurrently with one key. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> How many apply per key? Do all 5 answers match?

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
