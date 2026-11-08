# F4: The same request arrives 5 times at once

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F4 |
| Handler claimed | Unique-index wait on idempotency_keys, then replay |
| Invariants / audits | I3, A3 |
| Script | [`scripts/chaos/F04-duplicates-in-flight.sh`](../../scripts/chaos/F04-duplicates-in-flight.sh) |
| Injection | Every new transfer is sent 5 times concurrently with one key. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

How many apply per key? Do all 5 answers match?

## Actual

`F04duplicatesinflight-20261108-043248`, dv6, Nov 8, 2026. 20 workers, 30 s; every new transfer sent **5 times at once** with the same key.

```
keys sent 3630, final {"201":3630}, retries {}
replays checked 365, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 144 / p95 200 / p99 267 / max 373

caught up 1s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 3630)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 7300)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
outbox lag ms: p50 32 / p95 54 / max 94
AUDIT PASSED
```

## Notes

- **18,150 requests (3,630 keys × 5 concurrent), 3,630 transfers.** Each key was applied once (A3), and all 5 answers per key were byte-identical (`in-flight dupe mismatches 0`).
- **Why it works:** the first request's `INSERT … ON CONFLICT DO NOTHING` on `idempotency_keys` holds the unique-index entry. The other four wait on it, then see the committed row and replay its stored response (decision 0005). No Redis lock, no application-level mutex.
- The key is claimed before any account lock, so duplicates queue on the key and never hold account locks while waiting: 0 deadlocks.

## Fix PR

None needed.
