# F16: A relay freezes with its connection still open

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F16 |
| Handler claimed | idle_session_timeout = 15 s on the relay role |
| Invariants / audits | I6, A8 |
| Script | [`scripts/chaos/F16-relay-frozen.sh`](../../scripts/chaos/F16-relay-frozen.sh) |
| Injection | `docker compose pause relay-2` at t=15 s, unpaused at t=45 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

How long until its partitions move? What does relay-2 do after unpause?

## Actual

`F16relayfrozen-20261108-035424`, dv6, Nov 8, 2026 (after PR #11; the first audit passed).

```
-- t=16s  docker compose pause relay-2
ok: frozen relay's partitions taken over (16s)
detected + taken over after 16s (design: ~15s)
-- t=45s  docker compose unpause relay-2
ok: relay-2 rejoined (2s)

keys sent 19535, final {"201":19535}, retries {}
replays checked 1902, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 156 / p95 228 / p99 278 / max 408

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 19535)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 39110)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 39110, duplicate 0, early 0
outbox lag ms: p50 68 / p95 260 / max 15951
AUDIT PASSED
```

## Notes

- **The timeout works as designed.** A frozen relay keeps its TCP connection, so its locks look alive. Postgres ends the idle session after `idle_session_timeout = 15s` on the relay role, which frees the locks. The next 1 s rebalance moves the partitions. Measured: **16 s**.
- **The cost of a freeze is delay, not correctness:** outbox lag max 15.95 s is the frozen relay's partitions waiting out the timeout. Duplicates 0: the freeze landed between batches.
- **Rejoin:** on unpause, relay-2's next query failed on its dead session. It reset, reconnected, and rejoined in 2 s (back to 4/4/4).
- A shorter timeout means faster takeover but risks cutting a healthy but slow relay. A healthy relay queries at least every 1 s, so 15 s leaves a wide margin; tuning it is a trade-off, not a fix.

## Fix PR

None needed.
