# F15: Relays join, leave and rejoin under load

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md) / [outbox-design.md §7](../outbox-design.md), F15 |
| Handler claimed | Fair-share rebalance; advisory locks are exclusive |
| Invariants / audits | A8 |
| Script | [`scripts/chaos/F15-join-rejoin.sh`](../../scripts/chaos/F15-join-rejoin.sh) |
| Injection | Relays go 1 → 2 → 3, relay-1 is killed, then relay-1 comes back. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Does ownership converge each time? Max owners per partition?

## Actual

`F15joinrejoin-20261108-040604`, dv6, Nov 8, 2026 (after PR #11; the first audit passed).

```
ok: relay-1 alone owns 12 (1s)
-- t=10s  relay-2 up      → ok: 2 relays (2s)
-- t=20s  relay-3 up      → ok: 3 relays (2s)
-- t=30s  relay-1 killed  → ok: 2 relays after kill (2s)
-- t=45s  relay-1 up      → ok: 3 relays after rejoin (1s)

keys sent 17752, final {"201":17752}, retries {}
replays checked 1760, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 147 / p95 214 / p99 261 / max 439

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 17752)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 35544)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 35544, duplicate 0, early 0
outbox lag ms: p50 76 / p95 163 / max 1124
AUDIT PASSED
```

## Notes

- **Four ownership changes under load, each settled in 1–2 s:** 12 → 6/6 → 4/4/4 → 6/6 → 4/4/4. No coordinator: each relay computes its fair share from the membership locks in `pg_locks`, gives back extras between batches and takes free partitions with `pg_try_advisory_lock`.
- **Never two owners for a partition** (A8 = 1), sampled every 0.5 s through every handover. Advisory locks are exclusive, so the coordination is Postgres's guarantee, not timing luck.
- **0 duplicates through the joins:** a relay only releases a partition between batches, so a handover never leaves a published-but-unmarked batch. The kill of relay-1 also landed between batches.
- Outbox lag max 1.1 s across all handovers.

## Fix PR

None needed.
