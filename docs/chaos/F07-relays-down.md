# F7: All relays are down while transfers continue

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F7 |
| Handler claimed | Events wait in the outbox and drain after restart |
| Invariants / audits | I6, A5, A7 |
| Script | [`scripts/chaos/F07-relays-down.sh`](../../scripts/chaos/F07-relays-down.sh) |
| Injection | Kill all 3 relays at t=15 s, start them at t=40 s. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Do transfers keep succeeding? What happens to the outbox lag max? Does anything go missing?

## Actual

`F07relaysdown-20261108-040906`, dv6, Nov 8, 2026 (the first audit passed).

```
-- t=15s  kill relay-1 relay-2 relay-3
-- t=30s  unsent while relays are down: 14542
-- t=40s  start all three
ok: relays own all partitions again (2s)

keys sent 21534, final {"201":21534}, retries {}
replays checked 2156, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 115 / p95 204 / p99 247 / max 405

caught up 0s after the load ended (consumer lag drain time)
PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 21534)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 43108)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 43108, duplicate 0, early 0
outbox lag ms: p50 7978 / p95 25959 / max 28008
AUDIT PASSED
```

## Notes

- **The outbox decouples writes from delivery.** With no relay running at all for 25 s, the API kept committing transfers (all 201, no retries); 14,542 events waited in Postgres by t=30 s.
- **Recovery:** the relays restarted, took all 12 partitions within 2 s, and drained the backlog before the load even ended (caught up 0 s after). Nothing was lost (OB = 0, A5b exact).
- **Lag shows the outage, not a defect:** p50 8 s / max 28 s, because a large share of this run's events were created during the 25 s with no relays.
- 0 duplicates: a SIGKILL between batches leaves nothing published-but-unmarked.

## Fix PR

None needed.
