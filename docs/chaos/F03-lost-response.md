# F3: The client never sees a committed response and retries

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F3 |
| Handler claimed | Stored response replayed for the same key and payload |
| Invariants / audits | I3, A3 |
| Script | [`scripts/chaos/F03-lost-response.sh`](../../scripts/chaos/F03-lost-response.sh) |
| Injection | The first attempt times out after 50 ms; retries use the same key; 30% of answered requests are also re-sent. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

How many transfers are applied compared with the keys that got 201? Are replays identical?

## Actual

`F03lostresponse-20261108-042935`, dv6, Nov 8, 2026. 20 workers, 30 s. The first attempt of every request times out on the client after **50 ms** (the server keeps going); retries reuse the key with a 2 s timeout; 30% of answered requests are re-sent.

```
keys sent 7037, final {"201":7037}, retries {"timeout":3897}
replays checked 2130, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 31 / p95 50 / p99 81 / max 200

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 7037)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 14114)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
outbox lag ms: p50 61 / p95 115 / max 283
AUDIT PASSED
```

## Notes

- **3,897 responses "lost"** (the client gave up after 50 ms on the first attempt). In many of those, the server had already committed the transfer.
- **Every retry with the same key was safe:** exactly **7,037 transfers applied for 7,037 keys** that ended with 201 (A3). A transfer whose response was lost was replayed, not applied again.
- **Replays are byte-identical:** 2,130 deliberate re-sends, 0 mismatches (decision 0005: response stored as `json`, returned with `Idempotent-Replayed: true`).
- This is the failure idempotency keys exist for, and the reason a payments client must never generate a new key when it retries.

## Fix PR

None needed.
