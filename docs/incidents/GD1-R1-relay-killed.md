# GD1-R1: a relay is killed

| | |
|---|---|
| Game | `gameday-20261110-003719`, round 1 ([guide](../gameday/round-1.md)) |
| Fault | `docker compose kill relay-2` (SIGKILL) at 22:46:15Z |
| Fault held | ~17 min (fixed 23:03:31Z) |
| Impact | None to clients or correctness. relay-2's 4 partitions moved to the other relays in under 1 s. |
| Machine | HP dv6, Docker Compose (laptop numbers) |

## Timeline (UTC)

| Time | Event | Source |
|---|---|---|
| 22:46:15 | relay-2 killed | `break 1` |
| 22:46:15.623 | relay-3 takes partitions 4, 5 (`"live":2,"target":6,"owned":[4,5,6,7,8,9]`) | relay-3 log |
| 22:46:15.853 | relay-1 takes partitions 10, 11 (`"live":2,"target":6,"owned":[0,1,2,3,10,11]`) | relay-1 log |
| next scrapes | Partitions owned `12`, Relays live `2`, Firing alerts `1`; relay-1 and relay-3 rise in "Events published per relay" | Grafana |
| | TargetDown firing for `relay-2:9464` (22–23 s after the break in the CI runs) | Alerts tab |
| 23:03:31.354 | `docker compose start relay-2`: `started` | relay-2 log |
| 23:03:32.527 | relay-2 back with 4 partitions (`"live":3,"target":4,"owned":[8,9,10,11]`) | relay-2 log |
| 23:04:14 | green check passes, on its first run after the fix | `wait-green` |

## How it was noticed

TargetDown on `relay-2:9464`, and Relays live dropping to `2`. Partitions owned stayed `12`, so the dashboard showed both that a relay was down and that no work was stranded.

## How it was confirmed

- `docker compose ps -a`: relay-2 `Exited (137)`. 137 is 128 + 9, SIGKILL: it was killed, it didn't crash.
- relay-2's last log lines are from its startup, with no `shutdown` line. A killed process can't log on its way out.
- relay-1 and relay-3 `ownership` lines: 6 partitions each, together 0–11, no overlap.

## What went well

- Takeover in 0.6–0.9 s, with nothing to configure: the dead session's locks were released as soon as its connection closed.
- Rejoin and rebalance to 4 / 4 / 4 about 1.2 s after relay-2 started.

## What to improve

- The guide's `--since 5m` missed the ownership lines when the step was reached later. `--since 30m` found them. ([action item 4](README.md#action-items-one-pr-each))
- The game script recorded recovery as 1080 s after the break, which is when the check was run, not when relay-2 was back. ([action item 2](README.md#action-items-one-pr-each))
