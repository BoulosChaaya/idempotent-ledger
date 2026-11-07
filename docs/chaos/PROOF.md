# Proof: The plan's proof of work

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), Proof |
| Handler claimed | Everything above, together |
| Invariants / audits | All |
| Script | [`scripts/chaos/PROOF.sh`](../../scripts/chaos/PROOF.sh) |
| Injection | 50 workers with same-key retries; Redpanda restart at t=25 s, relay-3 killed at t=50 s and back at t=70 s; 3 runs in a row on fresh stacks. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## Predicted (written before running)

> Will all three runs pass every audit?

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
