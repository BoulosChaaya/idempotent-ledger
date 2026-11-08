# F1: Opposite-direction transfers lock the same two accounts

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F1 |
| Handler claimed | Lock both accounts in ascending ID order (decision 0004) |
| Invariants / audits | I7, A6 |
| Script | [`scripts/chaos/F01-deadlock.sh`](../../scripts/chaos/F01-deadlock.sh) |
| Injection | Phase A runs the API with `CHAOS_LOCK_ORDER=from_to`, 20 workers on only 2 accounts. Phase B repeats it with sorted locks. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

What happens to deadlocks, throughput, latency and correctness in phase A? And in phase B?

## Actual

`F01deadlock-20261108-042102`, dv6, Nov 8, 2026. 20 workers, only 2 accounts (maximum A→B / B→A contention), 30 s per phase, each on a fresh stack.

### Phase A: `CHAOS_LOCK_ORDER=from_to` (handler off)

```
ok: api running with CHAOS_LOCK_ORDER=from_to
keys sent 27, final {"201":27}, retries {"503":8,"timeout":383}
replays checked 3, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 1342 / p95 1949 / p99 1982 / max 1982

PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 27)
PASS  A3b  funding transfers (one per account) (= 2)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 58)
FAIL  A6   deadlocks during the run: expected 0, got 160
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
outbox lag ms: p50 3046 / p95 7094 / max 8039
AUDIT FAILED: 1 check(s)   (expected: A6 is the failure this phase exists to show)
```

### Phase B: locks sorted by account id (handler on)

```
keys sent 3683, final {"201":3683}, retries {}
replays checked 381, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 148 / p95 212 / p99 280 / max 739

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 3683)
PASS  A3b  funding transfers (one per account) (= 2)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 7370)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
outbox lag ms: p50 92 / p95 140 / max 675
AUDIT PASSED
```

```
F01 RESULT
phase A (from→to): 160 deadlocks. Expected > 0: proves the scenario can produce the failure.
phase B (sorted):  audit exit 0. Expected 0.
```

## Notes

| | Phase A (from→to) | Phase B (sorted) |
|---|---|---|
| Deadlocks | **160** | **0** |
| Transfers completed in 30 s | **27** | **3,683** (136×) |
| Latency p50 / p99 | 1,342 / 1,982 ms | 148 / 280 ms |
| Client retries | 383 timeouts, 8× 503 | none |
| Ledger + projection correct | yes | yes |

- **A deadlock here is an availability failure, not a correctness failure.** Postgres detected each one (after `deadlock_timeout`) and rolled back one transaction. The API returned 503 or the client timed out, and the client retried with the same Idempotency-Key. Every ledger audit passed in phase A: nothing was half-written or applied twice.
- **The cost is the collapse:** 27 transfers in 30 s instead of 3,683, because transactions spent their time waiting on each other and being killed.
- **Sorted lock order removes the cycle entirely** (decision 0004): zero deadlocks under the same contention.
- Interview line: idempotent retries made a broken lock order *safe*; sorting the locks made it *fast*. You need both.

## Fix PR

None needed: phase B is the shipped behaviour. Phase A uses a chaos flag that is off by default.
