# GD1-R2: a relay freezes with its connection open

| | |
|---|---|
| Game | `gameday-20261110-003719`, round 2 ([guide](../gameday/round-2.md)) |
| Fault | `docker compose pause relay-2` at 23:11:19Z |
| Fault held | ~12.5 min (fixed 23:23:50Z) |
| Impact | None to clients or correctness. Events on relay-2's 4 partitions waited up to 15.4 s before the other relays took over. |
| Machine | HP dv6, Docker Compose (laptop numbers) |

## Timeline (UTC)

| Time | Event | Source |
|---|---|---|
| 23:11:19 | relay-2 frozen | `break 2` |
| 23:11:33.973 (+15.0 s) | `[16622] FATAL: terminating connection due to idle-session timeout` | postgres log |
| 23:11:34.481 (+15.5 s) | relay-3 takes 8, 9 (`"live":2,"target":6`) | relay-3 log |
| 23:11:34.921 (+15.9 s) | relay-1 takes 10, 11 (`"live":2,"target":6`) | relay-1 log |
| | Longest wait of a traced event: 15.4 s | `gameday.sh slowest` |
| ~23:23:50 | `docker compose unpause relay-2` | |
| 23:23:50.947 | `session_lost`, `"error":"terminating connection due to idle-session timeout","owned":[8,9,10,11]` | relay-2 log |
| 23:23:51.027 | `session_open`, `"pid":29853` (a new session) | relay-2 log |
| 23:23:52.107 | `ownership`, `"live":3,"target":4,"owned":[8,9,10,11]` | relay-2 log |
| 23:24:16 | green check passes, on its first run after the fix | `wait-green` |

## How it was noticed

For the first 15 s, the database's view looked healthy: relay-2's session still held its locks, so Relays live stayed `3` and Partitions owned `12`. The honest signals in that window were Prometheus failing to scrape relay-2 (leading to TargetDown) and the oldest unsent age climbing on exactly relay-2's four partitions.

## How it was confirmed

- `docker compose ps -a`: relay-2 `Up … (Paused)`. The container is there, but the process isn't running.
- **The Postgres log names the session it ended: `[16622]`.** relay-2's own `session_open` had logged `"pid":16622`. So the database-side event links to the service without needing anything from the frozen process.
- relay-2 logged nothing during the freeze. That silence is the signature of a hang.

## What went well

- **The split-brain guard held.** relay-2 woke believing it still owned `[8,9,10,11]`, 12 minutes after losing them. Ownership is a lock tied to a database session, and Postgres had already ended that session. So relay-2's first query failed and it rejoined from scratch, instead of acting on stale ownership. A8 (one owner per partition, sampled every 0.5 s) held for the whole game.
- Rejoin 1.2 s after `unpause`.

## What to improve

- relay-2's `Producer connected` came out as a multi-line `{ message: …, fac: 'BINDING' }` block from the Kafka client's default logger, not as a JSON line. ([action item 1](README.md#action-items-one-pr-each))
- Recovery recorded as 778 s after the break measures when the check was run. ([action item 2](README.md#action-items-one-pr-each))
