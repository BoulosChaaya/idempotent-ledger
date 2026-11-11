# GD2-R4: the projector stops

| | |
|---|---|
| Game | `gameday-20261111-022710`, round 4 ([guide](../gameday/round-4.md)) |
| Fault | `docker compose stop projector` at 00:29:06Z |
| Fault held | ~3 min 43 s (restarted 00:32:49Z) |
| Impact | None to clients or correctness. Projected balances fell behind for the whole stop. Events waited in Redpanda and were applied once on restart (game audit: duplicate 0). |
| Machine | HP dv6, Docker Compose (laptop numbers) |

## Timeline (UTC)

| Time | Event | Source |
|---|---|---|
| 00:29:06 | projector stopped | `break 4` |
| 00:29:07 (+1 s) | NOT green: `not running: projector exited` | round watcher |
| during | **TargetDown** (`projector:9464`) and **ProjectionLagging** fired | game's alert list |
| 00:32:49.158 | `docker compose start projector`: `"event":"started"` | projector log |
| 00:32:57 | green again, **8 s after the restart** (231 s after the break) | round watcher |

## How it was noticed

The green check failed within 1 s (`projector exited`). TargetDown named the projector. ProjectionLagging followed, once the lag had stayed above 1,000 entries for a minute.

## How it was confirmed

From the guide and CI ([round 4](../gameday/round-4.md)): Kafka lag and projection lag climb together while the outbox stays near 0. Events were leaving Postgres and waiting in Redpanda, so the fault sat after Redpanda, not before it.

## What went well

- Redpanda decoupled the two sides: the relays kept publishing at full rate the whole time.
- Caught up within 8 s of restarting, with 0 duplicates. A clean stop commits its offsets on the way out.

## What to improve

- The round's `--since` time is taken after `docker compose stop` has finished, so the projector's `shutdown` line (logged during the stop) fell just before it. ([fix 12](README.md#fix-list-both-games))
