# F3: The client never sees a committed response and retries

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F3 |
| Handler claimed | Stored response replayed for the same key and payload |
| Invariants / audits | I3, A3 |
| Script | [`scripts/chaos/F03-lost-response.sh`](../../scripts/chaos/F03-lost-response.sh) |
| Injection | The first attempt times out after 50 ms; retries use the same key; 30% of answered requests are also re-sent. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> How many transfers are applied compared with the keys that got 201? Are replays identical?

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
