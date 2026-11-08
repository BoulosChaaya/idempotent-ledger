# F10: NOTIFY never reaches the relays

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F10 |
| Handler claimed | 1 s polling fallback |
| Invariants / audits | I6 |
| Script | [`scripts/chaos/F10-missed-notify.sh`](../../scripts/chaos/F10-missed-notify.sh) |
| Injection | Relays run with `CHAOS_NO_LISTEN=1`. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Does everything still arrive? Outbox lag p50 compared with a normal run?

## Actual

`F10missednotify-20261108-041119`, dv6, Nov 8, 2026 (all relays with `CHAOS_NO_LISTEN=1`; the first audit passed).

```
keys sent 8898, final {"201":8898}, retries {}
replays checked 883, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 26 / p95 71 / p99 102 / max 173

caught up 3s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 8898)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 17836)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 17836, duplicate 0, early 0
outbox lag ms: p50 61 / p95 746 / max 1220
AUDIT PASSED
```

## Notes

- **The fallback works:** with no relay listening for NOTIFY, every event was still delivered, exactly once, by the 1 s poll.
- **What it costs, measured:** compared with runs that use NOTIFY (p95 ≈ 120 ms in F13/F14/F15), the tail here is **p95 746 ms, max 1.2 s**: the poll interval.
- **What this run does NOT show:** p50 stayed at 61 ms because under steady load the relay loop keeps finding work and never sleeps. NOTIFY only matters when a relay is idle. A low-traffic run (e.g. `WORKERS=1`) would show the full poll delay on most events; noted as a follow-up, not a failure.
- 10 workers instead of 50 (the scenario's setting), hence the lower API latency.

## Fix PR

None needed. Follow-up: a low-traffic variant to measure the idle case.
