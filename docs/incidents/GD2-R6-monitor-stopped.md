# GD2-R6: the monitor stops

| | |
|---|---|
| Game | `gameday-20261111-022710`, round 6 ([guide](../gameday/round-6.md)) |
| Fault | `docker compose stop monitor` at 00:49:51Z |
| Fault held | ~2 min 35 s (restarted 00:52:26Z) |
| Impact | **None to the ledger. Most of its monitoring went blind.** Every tile and alert fed by the monitor stopped, including the whole correctness group. A real fault in that window would have gone unreported. |
| Machine | HP dv6, Docker Compose (laptop numbers) |

## Timeline (UTC)

| Time | Event | Source |
|---|---|---|
| 00:49:51 | monitor stopped | `break 6` |
| 00:49:52 (+1 s) | NOT green: `not running: monitor exited` | round watcher |
| during | **TargetDown** (`monitor:9464`) is the only alert | game's alert list |
| 00:52:26.416 | `docker compose start monitor`: `"event":"started"` | monitor log |
| 00:52:34 | green again, **8 s after the restart** (163 s after the break) | round watcher |

## How it was noticed

TargetDown on `monitor:9464`, at `warning` severity, and the operator page's tiles turning to `no data`.

## How it was confirmed

From the guide and CI ([round 6](../gameday/round-6.md)):
- **Prometheus had no monitor series left** (0 `monitor_source_up` series).
- **The rest of the system carried on.** The API's counters and the projector's metrics kept updating, the Balances table kept reading the API, and the ledger itself still summed to 0.

## What went well

- The ledger, relays and projector don't depend on the monitor at all. Stopping it changed nothing they did.
- The monitor removes its series when it can't read rather than repeating old values (decision 0011), so the page showed `no data`, not stale numbers that look healthy.
- 8 s from restart to green.

## What to improve

- **Watching the watcher.** The correctness alerts (LedgerSumNotZero, PartitionOwnedTwice, ProjectionBalanceMismatch) and the pipeline alerts are all written against the monitor's series. With the monitor gone, they're simply false. The one remaining signal is a `warning`. ([fix 10](README.md#fix-list-both-games))
