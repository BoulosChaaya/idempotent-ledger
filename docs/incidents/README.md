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

### Game 1's gaps

The combined list of what to fix, for both games and CI, is [below](#fix-list-both-games).

## Game day 2: rounds 4–6

`gameday-20261111-022710`, same laptop, Nov 11, 2026. From this game on, the times come from the game's own round watcher (#43), which records when the system went NOT green and when it was green again, whenever anyone looks. All times below are UTC (local time is UTC+2).

| Report | Fault | Fault held | First NOT green | Back after the fix |
|---|---|---|---|---|
| [GD2-R4](GD2-R4-projector-stopped.md) | projector stopped | ~3 min 43 s | 1 s (`projector exited`) | 8 s after restart |
| [GD2-R5](GD2-R5-forgotten-lock.md) | a `psql` session left idle in transaction, holding a row lock | ~4 min 45 s | 16 s, and only from the open-transaction check | ~4 s after `pg_terminate_backend` |
| [GD2-R6](GD2-R6-monitor-stopped.md) | monitor stopped | ~2 min 35 s | 1 s (`monitor exited`) | 8 s after restart |

### The whole game, audited

```
keys sent 28759, final {"201":28759}, retries {"timeout":381}
replays checked 2864, replay mismatches 0, in-flight dupe mismatches 0, gave up 0
latency ms p50 13 / p95 30 / p99 89 / max 1437 (numbers from this machine)

PASS  A1   sum of all entries (= 0)
PASS  A2   transfers without exactly 2 entries summing to 0 (= 0)
PASS  A3   transfers applied for this run's keys = keys the client saw 201 for (= 28759)
PASS  A3b  funding transfers (one per account) (= 20)
PASS  I3   transfers whose key didn't record 201 (= 0)
PASS  A4   cached balance ≠ sum of entries, or customer < 0 (= 0)
PASS  A5   accounts where projection last_seq ≠ ledger entry_seq (= 0)
PASS  A5b  entries applied by the projector (= entries in ledger) (= 57558)
PASS  A6   deadlocks during the run (= 0)
PASS  A7   accounts where projected balance ≠ ledger balance (= 0)
PASS  A8   max sessions holding one partition at any sample (= 1)
PASS  OB   outbox rows never sent (= 0)
PASS  BM   projector balance_mismatch (= 0)
PASS  RJ   projector rejects (= 0)
projector applied 57558, duplicate 0, early 0
outbox lag ms: p50 25 / p95 53 / max 5739
AUDIT PASSED
```

- **No money lost, created or applied twice through three more faults.**
- **`retries {"timeout":381}` all came from round 5.** Each was a client giving up after 2 s and retrying with the same key. Every one of those transfers ended `201`, applied once.
- **The outbox lag max (5.7 s) is round 5, and it isn't the relays.** The five slowest rows were all created at 00:41:41, about 5 s before the forgotten session was ended (00:41:46.9). `outbox.created_at` defaults to `now()`, which in Postgres is the time the *transaction started*. These transactions started, waited for the locked row, and committed when the lock was released, and the relays published them within milliseconds. The lag figure includes the transaction's own lock wait (fix item 11).

### Alerts that fired during the game

`TargetDown` (rounds 4 and 6) and `ProjectionLagging` (round 4). **Nothing fired for round 5**, though writes nearly stopped for almost 5 minutes and Postgres cancelled 374 statements.

## Fix list, both games

One PR each. **All 13 are done** (Nov 11, 2026); each links the PR that fixed it. Fix 6 removes the trigger of the startup SIGSEGV; the SIGABRT seen as Redpanda came back is still caught by the bulkhead and is reported upstream.

| # | Gap | Seen in | Fix | Status |
|---|---|---|---|---|
| 1 | The Kafka client logs through its default logger: multi-line, unstructured blocks, about 9,900 lines in 2 minutes while the broker is down. | GD1 R2, R3 | Give every Kafka client (relay, projector, monitor worker) a logger that writes one JSON line per event, at warn level and above, with repeats rate-limited. | **done**, #54 |
| 2 | `gameday.sh` recorded recovery only when someone ran a check. | GD1 R1–R3 | A background watcher records NOT green and green again. | **done**, #43 |
| 3 | The "alerts that fired" window starts 5 s before the load, and catches startup's `PartitionsUnowned`. | GD1 startup | Start the window once 12 partitions are owned. | **done**, #51 |
| 4 | Dig commands used fixed `--since` windows. | GD1 R1 | `gameday.sh since`, and `--since` the break. | **done**, #43 |
| 5 | One cause raised four alerts in R3, and only two name it. | GD1 R3 | Design note first: Alertmanager inhibition and grouping, and whether to add Alertmanager at all. | **done**, #55 |
| 6 | The monitor's Kafka child crashed natively twice in game 1: SIGSEGV at startup (22:37:42Z, before the consumer group existed) and SIGABRT as Redpanda came back (23:38:50Z). The bulkhead restarted it both times. | GD1 startup, R3 | Add both, with their triggers, to upstream issue #374. If the startup trigger is confirmed, skip the group-offset read until the group exists. | **done**, #56; both crashes reported upstream ([comment](https://github.com/confluentinc/confluent-kafka-javascript/issues/374#issuecomment-6799135065)) |
| 7 | **No alert when writes stall behind a lock.** For about 5 minutes, transfers on one account waited and timed out, and everything looked green. | GD2 R5 | The monitor exports the oldest open transaction's age and the number of sessions waiting on a lock. Add alerts on both, and on created-transfers dropping to near 0 while the load runs. | **done**, #47 |
| 8 | **The API doesn't count requests whose client hung up first.** Its 503s after 5 s went to clients gone at 2 s and were never recorded: 0 retryable and 0 5xx while Postgres cancelled 374 statements. | GD2 R5 (and CI) | Count aborted requests by route (Fastify's `onRequestAbort`), so latency and errors include them. | **done**, #48 |
| 9 | **Lock waits hold a pool connection for the full 5 s statement timeout.** Retries piled up behind the lock (8–9 sessions in CI). | GD2 R5 (and CI) | Give the app role a `lock_timeout` well under `statement_timeout`, so a transfer stuck on a lock fails fast and frees its connection. Measure the effect in a re-run of round 5. | **done**, #46 |
| 10 | **With the monitor down, every correctness alert is silent**, and the only alert is a `warning` TargetDown. | GD2 R6 | Make TargetDown on the monitor critical, and add `absent()` alerts for the monitor's key series. | **done**, #53 |
| 11 | `outbox.created_at` is the transaction's start time, so outbox lag includes lock waits before commit. | GD2 R5 | Default it to `clock_timestamp()` (the moment of the insert, which comes after the row locks), or document what the figure measures. | **done**, #52 |
| 12 | `break` records the break time after the break command finishes, so `--since` misses the first second (the projector's `shutdown` line in R4). | GD2 R4 | Take the time before running the break. | **done**, #50 |
| 13 | After a broker restart, the monitor's Kafka child could stay alive but stuck, and the Kafka source stayed down (300 s in 1 CI run of 4). | CI smoke R3 | Replace a child after a timed-out read or 3 failed reads. | **done**, #44 |
