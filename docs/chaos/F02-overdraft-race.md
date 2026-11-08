# F2: Concurrent debits on nearly empty accounts

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F2 |
| Handler claimed | Funds check under the row lock + CHECK constraint backstop |
| Invariants / audits | I4, A4 |
| Script | [`scripts/chaos/F02-overdraft-race.sh`](../../scripts/chaos/F02-overdraft-race.sh) |
| Injection | 50 workers, 3 accounts funded with 5,000 cents each. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

How many 409s? Does any customer balance go below 0?

## Actual

`F02overdraftrace-20261108-042725`, dv6, Nov 8, 2026. 50 workers, 3 customer accounts funded with 5,000 cents each, 30 s.

```
keys sent 3568, final {"201":3354,"409":214}, retries {}
replays checked 355, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 377 / p95 529 / p99 594 / max 768
customer balances: 286, 8611, 6103

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 3354)
PASS  A3b  funding transfers (one per account) (= 3)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 6714)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
outbox lag ms: p50 106 / p95 201 / max 380
AUDIT PASSED
```

## Notes

- **No overdraft under 50-way contention on 3 accounts:** 214 transfers refused with 409 insufficient_funds. The final balances (286 + 8,611 + 6,103 = **15,000**) are all ≥ 0 and add up to exactly what was funded.
- **The funds check works because it runs under the row lock** (`SELECT … FOR UPDATE`, design §4 step 3): two debits can't both read the same old balance. The `CHECK (balance >= 0)` constraint never had to fire.
- **409s are stored with their keys** (decision 0005), so 355 replays of answered requests, 409s included, all matched.
- Latency is higher than in other runs (p50 377 ms) because 50 workers queue on just 3 account rows: contention, not a defect.

## Fix PR

None needed.
