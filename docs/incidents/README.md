# Incident reports

Blameless write-ups of faults handled by a person through the system's own signals: dashboards, alerts, logs and traces. Each one says what happened, how it was noticed, how it was fixed, and what to improve. Each improvement becomes one PR.

## Game day 1: rounds 1–3

`gameday-20261110-003719`, HP dv6 (i7-2630QM, 4 cores, 8 GB), Ubuntu, Docker Compose, Nov 10, 2026. Guide: [docs/gameday/](../gameday/README.md). All numbers are from this laptop.

| Report | Fault | Fault held | Work moved / noticed | Back after the fix |
|---|---|---|---|---|
| [GD1-R1](GD1-R1-relay-killed.md) | relay-2 killed | ~17 min | partitions moved in 0.6–0.9 s | rejoined ~1.2 s after `start` |
| [GD1-R2](GD1-R2-relay-frozen.md) | relay-2 frozen | ~12.5 min | Postgres cut it at +15.0 s, partitions moved at +15.5–15.9 s | rejoined 1.2 s after `unpause` |
| [GD1-R3](GD1-R3-redpanda-down.md) | Redpanda stopped | ~9 min | writes answered `201` throughout | green at the first check, within ~90 s of restart |

"Back after the fix" comes from the services' logs. The game script's own "green again" lines measured when someone next ran a check, not when the system recovered, so they aren't used here (action item 2).

### The whole game, audited

The load ran through all three faults: 4 clients, about 20 transfers a second, each retrying like a correct client.

```
keys sent 72027, final {"201":72027}, retries {}
replays checked 7080, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 14 / p95 30 / p99 43 / max 612 (numbers from this machine)

PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 72027)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 144094)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 144094, duplicate 0, early 0
outbox lag ms: p50 30 / p95 354795 / max 551828
AUDIT PASSED
```

- **No money was lost, created or applied twice through three faults.** Every transfer a client saw `201` for is in the ledger exactly once (A3), and every one of its 144,094 events was projected exactly once (A5b, duplicate 0).
- **The client never noticed.** `retries {}`: no request was ever shed or timed out. The API's p99 stayed at 43 ms. None of the three faults is on the write path.
- **Outbox lag shows the cost.** The p50 is 30 ms. The p95 (355 s) and max (552 s, about 9.2 min) are round 3, where events waited in Postgres for the whole Redpanda outage. The cost of these faults is delay, never loss.

### Alerts that fired during the game

`MonitorSourceDown`, `OutboxStalled`, `ProjectionLagging` and `TargetDown` each belong to a round, and their reports cover them. **`PartitionsUnowned`** fired for a single evaluation at 22:38:14.5Z, during startup, not during any round (action item 3).

### Startup

The monitor's Kafka offset reader crashed once at 22:37:42Z, with `"event":"kafka_worker_exited","signal":"SIGSEGV"`. The bulkhead restarted it in 1 s (`restartInMs: 1000`), and the monitor itself kept serving metrics. It's the upstream crash reported on [confluent-kafka-javascript #374](https://github.com/confluentinc/confluent-kafka-javascript/issues/374). It happened before the projector started (22:38:13Z), so the consumer group the reader asked about didn't exist yet. That's a likely trigger, from one occurrence (action item 6).

### Action items: one PR each

| # | Gap | Seen in | Proposed fix |
|---|---|---|---|
| 1 | The Kafka client logs through its default logger: multi-line, unstructured blocks, about 9,900 lines in 2 minutes while the broker is down. | R2 (relay-2 `Producer connected`), R3 (projector) | Give every Kafka client (relay, projector, monitor worker) a logger that writes one JSON line per event, at warn level and above, with repeats rate-limited. |
| 2 | `gameday.sh` records recovery only when someone runs a check, so "green again" measures the person, not the system. | R1–R3 | Watch in the background after `break`, and record the moment every check passes again. |
| 3 | The "alerts that fired" list includes 5 s before the load started, and catches the startup moment when no relay owned partitions yet. | Startup | Start the window after the pipeline is up (12 partitions owned), not 5 s before the load. |
| 4 | The guide's dig commands use fixed windows (`--since 3m`, `--since 5m`), which miss the lines when a person takes longer to reach that step. | R1 | `break` prints the break time, and the dig commands use `--since <break time>`. |
| 5 | One cause raised four alerts in R3, and only two of them name it (TargetDown on `redpanda:9644`, MonitorSourceDown `kafka`). | R3 | A design note first, not code: Alertmanager inhibition rules (a down broker silences its downstream symptoms) and alert grouping. The laptop has no Alertmanager yet, so this decides whether to add one. |
| 6 | The monitor's Kafka reader crashed at startup, likely while asking about a consumer group that didn't exist yet. | Startup | Add the trigger to upstream issue #374 once a second occurrence confirms it. If confirmed, skip the group-offset read until the group exists. |
