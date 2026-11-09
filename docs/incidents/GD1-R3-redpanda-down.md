# GD1-R3: Redpanda stops

| | |
|---|---|
| Game | `gameday-20261110-003719`, round 3 ([guide](../gameday/round-3.md)) |
| Fault | `docker compose stop redpanda` at 23:29:41Z |
| Fault held | ~9 min (longest event wait 551.8 s) |
| Impact | Writes unaffected: every transfer answered `201`, with no retries. Delivery to the projection was delayed for the whole outage, about 11,000 transfers (~22,000 events), all delivered once after restart. |
| Machine | HP dv6, Docker Compose (laptop numbers) |

## Timeline (UTC)

| Time | Event | Source |
|---|---|---|
| 23:29:41 | Redpanda stopped (`Exited (0)`, a clean stop) | `break 3` |
| from 0 s | API keeps answering `201` | load: `retries {}` for the whole game |
| during | TargetDown `redpanda:9644`, MonitorSourceDown `source="kafka"`, OutboxStalled, ProjectionLagging firing. TransfersRetryable and PartitionsUnowned inactive. | Alerts tab |
| during | Balances on the operator page ~600–700 entries `behind` per account. Ledger and projected differ, marked amber `behind`, not red `MISMATCH`. | operator page |
| during | `"event":"publish_failed","rows":100,"error":"Local: Message timed out","retryInMs":1240–4412` | relay-1 log |
| during | Projector log: `Error: host resolution failure`, in multi-line blocks | projector log |
| ~23:38:53 | Redpanda back. The longest-waiting traced events published after 551.8 s. | `gameday.sh slowest` |
| 23:40:21 | green check passes, on its first run after the fix | `wait-green` |

## How it was noticed

Four alerts for one cause. Only two of them name it: **TargetDown** on `redpanda:9644` and **MonitorSourceDown** with `source="kafka"`. **OutboxStalled** and **ProjectionLagging** are downstream symptoms. Paged by one of those alone, you'd still have to work out that Kafka is the cause.

## How it was confirmed

- Relays: full 100-row batches failing with `Local: Message timed out` (the producer's 10 s limit), retried with jittered backoff of up to 5 s. Nothing was marked sent, so nothing was lost.
- Projector: `Error: host resolution failure`. Earlier in an outage (CI), its first lines read `Disconnected: connection closed by peer`. Once a container is stopped, Docker removes its name from the network's DNS, so the error changes from "the broker went away" to "there is no broker by that name". The error text tells you how long it's been gone.
- `docker compose ps -a redpanda`: `Exited (0)`.

## What went well

- **Writes never depended on Kafka.** The transactional outbox kept every event in Postgres. API p99 for the game was 43 ms.
- After restart, the relays sent the whole backlog in order, and the projector applied each event once (audit: duplicate 0, A5 and A7 pass).
- The operator page kept lag and corruption apart: `N behind` in amber, never `MISMATCH`.

## What to improve

- **Log flood.** The Kafka client's default logger printed multi-line blocks over and over: about 9,900 lines in 2 minutes in CI. That buries the useful lines and breaks one-event-per-line log tools. ([action item 1](README.md#action-items-one-pr-each))
- **One cause, four alerts.** ([action item 5](README.md#action-items-one-pr-each))
