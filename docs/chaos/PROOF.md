# Proof: The plan's proof of work

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), Proof |
| Handler claimed | Everything above, together |
| Invariants / audits | All |
| Script | [`scripts/chaos/PROOF.sh`](../../scripts/chaos/PROOF.sh) |
| Injection | 50 workers with same-key retries; Redpanda restart at t=25 s, relay-3 killed at t=50 s and back at t=70 s; 3 runs in a row on fresh stacks. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Will all three runs pass every audit?

## Actual

`PROOF-20261108-043941`, dv6, Nov 8, 2026. Three runs, each on a fresh stack: 50 workers × 90 s, retrying with the same keys (20% of answered requests re-sent); `docker compose restart redpanda` at ~t=25 s; `relay-3` SIGKILLed at t=50 s and back at t=70 s.

| Run | Transfers (= keys with 201) | Events applied | Replays checked / mismatches | Duplicates dropped | Caught up | Outbox lag p95 / max | API p99 | Audit |
|---|---|---|---|---|---|---|---|---|
| r1 `PROOF-20261108-043941-r1` | 25,074 | 50,188 | 4,950 / 0 | 3 | 0 s | 147 / 2,182 ms | 273 ms | PASSED |
| r2 `PROOF-20261108-044136-r2` | 24,390 | 48,820 | 4,767 / 0 | 0 | 0 s | 146 / 2,122 ms | 283 ms | PASSED |
| r3 `PROOF-20261108-044335-r3` | 24,664 | 49,368 | 4,950 / 0 | 0 | 1 s | 144 / 2,096 ms | 270 ms | PASSED |
| **Total** | **74,128** | **148,376** | **14,667 / 0** | 3 | | | | **3 / 3** |

Every run, every check:

```
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
```

```
PROOF RESULT
run 1 PASSED (chaos-runs/PROOF-20261108-043941-r1)
run 2 PASSED (chaos-runs/PROOF-20261108-044136-r2)
run 3 PASSED (chaos-runs/PROOF-20261108-044335-r3)
```

## Notes

- **The plan's Phase 4 gate ("the chaos proof passes three runs in a row") is met** on the HP dv6, with the plan's audit list checked in full each time: total ledger balance = 0 (A1), no transfer applied twice (A3, I3), every committed transfer reached the consumer exactly once after dedupe (A5, A5b, A7), no deadlock errors (A6).
- **Two faults per run, under full load,** with no client-visible effect: all 74,128 requests got 201, with no retries needed and API p99 ≤ 283 ms.
- **The Redpanda restart in this script is quick** (`restart`, a few seconds), so it was absorbed by the Kafka client's internal retries; the outbox lag max of ~2.1 s is that blip. The long-outage case, where the relay's own backoff runs, is covered separately by F09 (20 s down, `publish_failed` 6).
- **The relay kill landed between batches in r2 and r3** (0 duplicates); in r1 it caught one batch in flight, and its 3 events were republished and dropped as duplicates.
- All numbers are laptop numbers from synthetic load (design.md §8).

## Fix PR

None needed. The fixes that got here, found on this laptop before the proof: [#11](https://github.com/BoulosChaaya/idempotent-ledger/pull/11) (projector batching) and [#28](https://github.com/BoulosChaaya/idempotent-ledger/pull/28) (F12 scenario strength).
