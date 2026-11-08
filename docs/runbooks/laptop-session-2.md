# Laptop session 2: Phase 5 observability

**Machine:** HP dv6 (i7-2630QM, 4 cores, 8 GB), Ubuntu, Docker Compose.
**Goal:** run PRs 5a (metrics) and 5b (Grafana) on your machine, then watch the system fail through its own signals instead of audit SQL.
**Time:** Part 1 about 35 min, Part 2 about 10 min, Part 3 a minute.

Every command runs from `~/Downloads/idempotent-ledger`. Each step shows the expected output. If what you see differs, stop and send it to Claude.

This runbook grows by one part per PR (5c tracing and the rest come later).

---

## Part 1: Metrics, Prometheus and Grafana

### 1.1 Get the merged code

### Terminal
```bash
cd ~/Downloads/idempotent-ledger
git checkout main
git pull
git log --oneline -1
```
**Expected:** `Merge pull request #… from BoulosChaaya/p5/grafana`. If it says `p5/metrics` instead, 5b isn't merged yet: stop and tell Claude.

### 1.2 Two new passwords

The new `ledger_monitor` DB role and Grafana's admin login each need one. Compose refuses to start without them.

### Terminal
```bash
grep -q '^LEDGER_MONITOR_PASSWORD=' .env || echo "LEDGER_MONITOR_PASSWORD=$(openssl rand -hex 24)" >> .env
grep -q '^GRAFANA_ADMIN_PASSWORD=' .env  || echo "GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 24)" >> .env
chmod 600 .env
grep -c '^LEDGER_\|^GRAFANA_' .env
```
**Expected:** `6` (migrator, app, relay, projector, monitor, grafana).

You'll need the Grafana password to log in. Show it only when you need it:
```bash
grep '^GRAFANA_ADMIN_PASSWORD=' .env | cut -d= -f2
```

### 1.3 Recreate the database (new role)

Roles are created only when the data volume is first created (`db/init/00-roles.sh`), so a new role means a fresh volume. The same goes for Grafana's admin password: Grafana stores it on first start.

### Terminal
```bash
docker compose --profile test --profile chaos down -v
docker compose --profile test --profile chaos build
docker compose up -d --wait --wait-timeout 240 redpanda api
curl -s http://127.0.0.1:3000/health
```
**Expected:** `{"status":"ok","db":"ok"}`

### 1.4 Tests, then the pipeline

### Terminal
```bash
docker compose run --rm test
```
**Expected:** `Test Files  N passed (N)` with no `failed` (14 files). The new ones:
- `monitor.test.ts`: the monitor's role can't read payloads or write, and a Kafka child killed with SIGSEGV is replaced
- `api-metrics.test.ts`
- `observability-config.test.ts`: every panel and alert queries a metric that exists

```bash
./scripts/e2e-pipeline.sh
```
**Expected:** ends with `E2E PIPELINE PASSED`, as in session 1.

### 1.5 Metrics and dashboard end to end

### Terminal
```bash
./scripts/metrics-check.sh
```
**Expected, in order:**
```
ok: 8 scrape targets up (api, 3 relays, projector, monitor, redpanda, prometheus)
== grafana
ok: grafana healthy
ok: grafana refuses requests without login
ok: data source reaches Prometheus
ok: dashboard 'Ledger pipeline' provisioned
== light traffic while Prometheus watches
ok: 30 transfers sent
== system state through Prometheus
ok: monitor reads postgres and kafka
ok: ledger sums to 0 (I1)
ok: outbox fully published
ok: 3 relays live
ok: 12 partitions owned
ok: no partition owned twice (A8)
ok: projector group caught up on Kafka
ok: API counted the e2e and check transfers
ok: projector recorded end-to-end lag
ok: relays published events
== readings
```
**Send Claude the whole `== readings` block.** The two latency lines are your laptop's first p95s. `firing alerts` should be `none`. `projection lag` above 0 is expected: some relay tests mark rows sent to a fake publisher, so those entries never reach the projector.

### 1.6 Look at it

**Grafana:** open **http://127.0.0.1:3001**, user `admin`, password from step 1.2. The home page is the **Ledger pipeline** dashboard.
- Top row (Correctness): all green. Ledger sum `0`, max owners `1`, partitions owned `12`, relays live `3`, firing alerts `0`.
- Pipeline row: the 30 check transfers show as a small bump in "Transfer written → balance projected".

**Prometheus:** open **http://127.0.0.1:9090**.
- **Status → Targets:** 8 targets, all `UP`.
- **Alerts:** every rule `inactive` (green).

### 1.7 Memory with everything running

### Terminal
```bash
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'
```
**Send Claude this table.** It's the memory budget with the monitor, Prometheus and Grafana added.

---

## Part 2: Watch a relay die (F13) on the dashboard

`OBSERVE=1` makes any chaos script start the monitor, Prometheus and Grafana with its fresh stack. At the end it lists every alert that fired while the load ran.

### Terminal
```bash
OBSERVE=1 ./scripts/chaos/F13-relay-dies.sh
```
As soon as it prints `watch: Grafana http://127.0.0.1:3001 …`, open Grafana, log in again (the stack is fresh), and set the time range to **Last 5 minutes**.

**What to look at while it runs:**
- **Partitions owned per relay:** three lines at 4. One relay's line stops when it's killed; the other two step up to 6. That step is the takeover the script times. When the relay comes back, all three return to 4.
- **Oldest unsent row age** and **Outbox unsent rows:** a short bump at the kill, back to near 0 after the takeover.
- **Scrape targets up:** the killed relay drops to 0, then back to 1.
- **Correctness row:** must stay green the whole time. That's the point of the scenario.

**At the end** the script prints the audit as usual, then `== alerts that fired during the load (Prometheus)`.

**Send Claude:**
1. the `AUDIT …` block and the load summary, as in session 1
2. the alerts list
3. a phone photo of the dashboard after the run (the Pipeline row is enough)

---

## Part 3: Stop

### Terminal
```bash
docker compose --profile test --profile chaos down -v
```
**Expected:** containers, network and volumes `Removed`, including `promdata` and `grafana`.

---

## If something goes wrong

| You see | Likely cause | Do |
|---|---|---|
| `required variable LEDGER_MONITOR_PASSWORD is missing` (or `GRAFANA_ADMIN_PASSWORD`) | step 1.2 skipped | run step 1.2 |
| `password authentication failed for user "ledger_monitor"` | old volume, role never created | step 1.3 (`down -v`) |
| Grafana login says invalid password | Grafana volume from before step 1.2 | `docker compose down -v`, then step 1.3 again |
| `FAILED: 8 scrape targets up`, a relay shows `down` | relays from a test still stopping | wait 10 s and rerun `./scripts/metrics-check.sh` |
| `FAILED: projector group caught up on Kafka` | projector still catching up on the dv6 | rerun once; if it fails again, send Claude `docker compose logs projector --tail 50` |
| `port is already allocated` on 9090 or 3001 | another Prometheus or Grafana (Project 1?) running | `docker ps`, stop that stack |
| A dashboard panel says "No data" | that process isn't running yet, or no traffic in the window | widen the time range; check **Scrape targets up** |
| `kafka_worker_exited` in the monitor's logs | the Kafka client's native crash (decision 0011), contained | nothing to do; tell Claude how often it shows |

## Upstream bug (reported)

The Kafka client's offset-fetch segfault (decision 0011) is tracked upstream in confluentinc/confluent-kafka-javascript issue #374. Your comment there (Nov 8, 2026) added the cause and the fix. If a maintainer replies, bring it to Claude.

## Solo-developer limits (said plainly)
- There's no Alertmanager and no on-call: alerts are visible, not delivered. Real paging needs routing, a rota and a second person.
- Prometheus here is a single instance with 7 days of data. Production runs at least two, or ships data to remote storage.
- Prometheus's UI has no login, and Grafana has one shared admin account. Both are bound to 127.0.0.1, so only the laptop can reach them. Anywhere else they'd need a reverse proxy with TLS and per-person accounts.
