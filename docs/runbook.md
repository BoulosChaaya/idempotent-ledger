# Runbook

How to run, watch and fix the ledger. Every "what you'll see" and every fix below was exercised on the HP dv6 laptop, in the chaos scenarios ([docs/chaos/](chaos)) or the game days ([docs/gameday/](gameday), [docs/incidents/](incidents)). Where a step has only been checked in CI, it says so.

All commands run from the repository root. Everything runs in Docker Compose. Every web UI listens on 127.0.0.1 only.

---

## 1. Start, check, stop

### First time on a machine
```bash
./scripts/setup-env.sh                                     # .env with random passwords (never overwrites one)
docker compose --profile test --profile chaos build
```

### A running, watched stack with steady traffic
```bash
./scripts/gameday/gameday.sh up          # fresh stack, everything observed, ~20 transfers/s
./scripts/gameday/gameday.sh status      # the health check, seven lines, ends GREEN or NOT GREEN
./scripts/gameday/gameday.sh end         # stops the traffic cleanly, audits everything
```
`up` starts from an **empty database** (`docker compose down -v` first). Don't run it on a stack whose data you want to keep.

### Just the core, no observability
```bash
docker compose up -d --wait redpanda api                   # postgres → migrate → api, plus redpanda
docker compose up -d relay-1 relay-2 relay-3 projector
curl http://127.0.0.1:3000/health                          # {"status":"ok","db":"ok"}
```

### Stop
```bash
docker compose --profile chaos down        # keeps the data
docker compose --profile chaos down -v     # deletes it (needed after new passwords or new DB roles)
```

### Where to look

| What | Address | For |
|---|---|---|
| Operator page | http://127.0.0.1:3002 | "Is anything wrong?" on one screen |
| Grafana | http://127.0.0.1:3001, dashboard **Ledger pipeline** | every metric over time. User `admin`, password in `.env` (`GRAFANA_ADMIN_PASSWORD`) |
| Alerts | http://127.0.0.1:9090/alerts | firing rules. Symptom alerts carry `likely_causes` (decision 0016) |
| Traces | http://127.0.0.1:16686 | one transfer from API to projection |
| Logs | `docker compose logs --since 10m <service>` | one JSON line per event. Find one kind with `grep '"event":"…"'` |

### Healthy looks like
- **Operator page:** Ledger sum `0.00`, Firing alerts `0`, Partitions owned `12 / 12`, Oldest unsent near `0s`, balances `in sync`.
- **Grafana:** "Partitions owned per relay" shows three flat lines at 4.
- **`gameday.sh status`:** seven `ok` lines.

---

## 2. Alerts: what each means and what to do

Severity `critical` means correctness is at risk, or you can't see whether it is. `warning` means delay or reduced capacity: no money is at risk.

### Correctness (critical)

These four have never fired outside a test that triggers them on purpose. If one fires, treat it as a bug. Collect evidence before changing anything.

| Alert | Means | Do |
|---|---|---|
| **LedgerSumNotZero** | The sum of all balances isn't 0: money was created or destroyed (invariant I1). | 1. Confirm in the database: `docker compose exec -T postgres psql -U postgres -d ledger -tAc "SELECT SUM(amount) FROM entries"`. 2. Stop new writes: `docker compose stop api`. Clients get connection errors and retry with the same key later, so nothing is lost. 3. Save evidence: `docker compose logs --no-color > incident-logs.txt`. 4. Find the transfer whose entries don't sum to 0: `SELECT transfer_id, SUM(amount) FROM entries GROUP BY transfer_id HAVING SUM(amount) <> 0`. |
| **PartitionOwnedTwice** | Two relay sessions hold the same outbox partition's lock. Events could be published out of order. | 1. `docker compose stop relay-1 relay-2 relay-3`. Events wait safely in the outbox. 2. Save the relay logs. 3. Start one relay, check `ownership` in its log, then the others. |
| **ProjectionBalanceMismatch** | The projector saw an event whose `balance_after` disagrees with its own projected balance. | 1. The **ledger** is the source of truth: the projection is a read model. 2. `docker compose stop projector` so it stops building on a wrong base. 3. Find the accounts that disagree, among those the projector has caught up on: `SELECT a.id, a.balance, p.balance FROM accounts a JOIN projected_accounts p ON p.account_id = a.id WHERE p.last_seq = a.entry_seq AND p.balance <> a.balance`. The projector counts mismatches but doesn't log which account. |
| **CorrectnessChecksBlind** | No data for the three alerts above: the monitor is down or can't read Postgres. Money could be wrong and nothing would say so. | 1. `docker compose ps -a monitor`. If it's `Exited`: `docker compose start monitor`. 2. If it's running: look for MonitorSourceDown(postgres), and check `docker compose logs --since 10m monitor`. Recovered 8 s after restart in game day 2, round 6. |

### Writes (critical, then warning)

| Alert | Means | Do |
|---|---|---|
| **WritesBlockedByOpenTransaction** (critical) | Transfers are waiting on a row lock held by a transaction that has been open for more than 10 s. Its labels name the holder (`application_name`, `state`). | 1. Find the session: `docker compose exec postgres psql -U postgres -d ledger -c "SELECT pid, application_name, state, date_trunc('second', now() - xact_start) AS open_for, left(query, 60) FROM pg_stat_activity WHERE datname = 'ledger' AND state <> 'idle' ORDER BY xact_start"`. 2. Find out whose it is before ending it, because it may be someone's half-finished work. 3. End it: `... -c "SELECT pg_terminate_backend(<pid>)"`, which rolls back its transaction. Green about 4 s after the fix in game day 2, round 5. |
| **TransfersRetryable** (warning) | The API answers over 1 transfer/s with `503 retryable`: nothing written, and the client should retry with the same key. | Check `likely_causes`: WritesBlockedByOpenTransaction (a lock), the DB pool panel full (pool exhausted, F12), or MonitorSourceDown(postgres) (Postgres down). |
| **LongOpenTransaction** (warning) | A transaction has been open for over 2 minutes, even with nobody waiting on it yet. It holds its locks and stops Postgres cleaning up behind it. | Same query as above. Ask its owner, or end it. |

### Pipeline (warning)

The outbox keeps every event in Postgres until it's published, so these mean **delay, not loss**.

| Alert | Means | Do |
|---|---|---|
| **PartitionsUnowned** | Some of the 12 outbox partitions have no relay. Their events aren't being published. | `docker compose ps -a relay-1 relay-2 relay-3`. A stopped relay: `docker compose start relay-N`. Normally the other relays take over in under 1 s (game day 1, round 1), so this firing means none could. |
| **OutboxStalled** | The oldest unpublished event is over 30 s old. | Usually the broker: TargetDown(`redpanda:9644`) and MonitorSourceDown(`kafka`) fire with it. `docker compose ps -a redpanda`, then `docker compose start redpanda`. Relays resend everything once it's back (game day 1, round 3: a 9-minute outage, all delivered once). Relay logs show `publish_failed`. |
| **ProjectionLagging** | Over 1,000 ledger entries aren't projected yet. Balances on the operator page show `N behind`. | TargetDown(`projector:9464`): `docker compose start projector`. It resumes from its committed offset (game day 2, round 4: caught up 8 s after restart, 0 duplicates). If OutboxStalled also fires, the broker is the cause, not the projector. |

### Processes (warning)

| Alert | Means | Do |
|---|---|---|
| **TargetDown** | Prometheus can't scrape a service. `instance` names it. | `docker compose ps -a <service>`: `Exited (137)` = killed, `Exited (0)` = stopped, `(Paused)` = frozen. Start or unpause it. **A frozen relay (`Paused`)** has its partitions moved after about 15 s anyway, because Postgres ends its idle session (game day 1, round 2). It still needs `docker compose unpause relay-N`. |
| **MonitorSourceDown** | The monitor can't read one source (`source="postgres"` or `"kafka"`). It drops that source's series rather than show stale numbers. | Check that source. For `kafka` with Redpanda up, the monitor replaces its Kafka reader by itself after 3 failed reads (fix 13). |

---

## 3. Using the existing tools to investigate

| Question | Command |
|---|---|
| Which events waited longest, and their traces? | `./scripts/gameday/gameday.sh slowest` (while a game is running). Or query `outbox` directly: `SELECT … sent_at - created_at …`. |
| What did a service say since a moment? | `docker compose logs --since 2026-11-11T00:29:06Z <service>`. RFC 3339, UTC. |
| Kafka client problems | `docker compose logs <service> \| grep '"event":"kafka_client"'`: one line per message, repeats folded into `repeatedSinceLast`. |
| Is everything consistent right now? | `./scripts/chaos/audit.sh` inside a chaos run, or `gameday.sh end` for a game. |

---

## 4. Secrets and data

- **Passwords** live only in `.env`: git-ignored, `chmod 600`, one per database role plus Grafana. `./scripts/setup-env.sh` creates them.
- **Rotating passwords:** the database roles get their passwords when the volume is first created, so new passwords mean a new volume. **This deletes the data:** `docker compose down -v`, remove `.env`, run `setup-env.sh`, start again.
- **Each service connects as its own role** with only the grants it needs. The monitor is read-only and can't see other sessions' SQL (decision 0011).
- **No backups are set up.** This is a local, single-machine build. A real deployment needs Postgres backups with point-in-time recovery, tested by restoring.

---

## 5. Limits: what this runbook doesn't cover

- **Nothing pages anyone.** There's no Alertmanager. Alerts show on the Alerts page and the operator page only (decision 0016 has the inhibition rules to start from).
- **One machine.** There's no failover for Postgres or Redpanda: either one down means writes stop or delivery waits, as the rounds above show.
- **Synthetic load only.** All numbers are laptop numbers.
- **Run by one person.** On-call, a second reviewer for fixes, and a security review would all be needed before anything like this held real money.
