# Chaos scenarios

One script per failure the ledger claims to survive (docs/design.md §5, outbox-design.md §7). Each one:

1. starts a **fresh stack** (`down -v`), so every counter belongs to this run,
2. runs the **load generator** (50 workers by default, retrying with the same keys),
3. **injects the fault** at fixed times,
4. **audits** A1–A8 and saves evidence in `chaos-runs/<run id>/`.

The exit code is 0 only if every audit passes. Results go into `docs/chaos/<scenario>.md`, one PR per scenario.

| Script | Failure | ≈ minutes on a laptop |
|---|---|---|
| F01-deadlock.sh | opposite-direction locks, with and without the fix | 4 |
| F02-overdraft-race.sh | concurrent debits on near-empty accounts | 2 |
| F03-lost-response.sh | client times out after commit, retries | 2 |
| F04-duplicates-in-flight.sh | 5 identical requests at once | 2 |
| F05-key-reuse.sh | same key, different amount | 1 |
| F06-api-killed.sh | API SIGKILL mid-load | 3 |
| F07-relays-down.sh | all relays down for 25 s | 3 |
| F08-crash-after-publish.sh | relay dies between publish and mark | 3 |
| F09-redpanda-restart.sh | broker down 20 s under load | 3 |
| F10-missed-notify.sh | no LISTEN, polling only | 2 |
| F11-projector-killed.sh | consumer SIGKILL, offsets uncommitted | 3 |
| F12-pool-exhausted.sh | 50 workers, 2 DB connections | 2 |
| F13-relay-dies.sh | one relay killed, then back | 3 |
| F14-split-brain.sh | relay's DB session cut every 2 s | 3 |
| F15-join-rejoin.sh | relays join, leave, rejoin | 3 |
| F16-relay-frozen.sh | relay paused with connection open | 3 |
| PROOF.sh | plan proof, 3 runs in a row | 15 |

**Watch a run:** prefix any script with `OBSERVE=1` to also start the monitor, Prometheus, Grafana (http://127.0.0.1:3001, dashboard "Ledger pipeline") and Jaeger (http://127.0.0.1:16686) with 5% of transfers traced (`TRACE_SAMPLE_RATIO` to change it). After the audit, the script lists every alert that fired during the run and saves it as `alerts-fired.txt`. Off by default, so plain runs stay comparable with the Phase 4 evidence.

Tuning knobs (env): `WORKERS`, `DURATION_S`, `ACCOUNTS`, `TIMEOUT_MS`, `FIRST_ATTEMPT_TIMEOUT_MS`, `DUP_RETRY_PCT`, `DUPES_IN_FLIGHT`, `FUNDING`, `PACE_MS` (pause per worker between transfers; 0 = none). The load also stops early on SIGTERM, finishing requests in flight before it reports, which is how the game day (`scripts/gameday/`) ends its open-ended load.

Chaos flags (`src/chaos/flags.ts`) are off unless a script sets them: `CHAOS_LOCK_ORDER=from_to` (F01), `CHAOS_CRASH_AFTER_PUBLISH=N` (F08), `CHAOS_NO_LISTEN=1` (F10). A service running with one logs `CHAOS_FLAGS_ON` at startup.
