# Laptop session 2: Phase 5 observability

**Machine:** HP dv6 (i7-2630QM, 4 cores, 8 GB), Ubuntu, Docker Compose.
**Goal:** run each Phase 5 PR on your machine as it merges, then watch the system fail through its own signals instead of audit SQL.
**Time:** Part 1 about 30 min, Part 2 about 10 min, Part 3 about 5 min plus one chaos scenario.

Every command runs from `~/Downloads/idempotent-ledger`. Each step shows the expected output. If what you see differs, stop and send it to Claude.

This runbook grows by one part per PR (5a metrics now; 5b Grafana, 5c tracing and the rest come later).

---

## Part 1: PR 5a, metrics (Prometheus + monitor)

### 1.1 Get the merged code

### Terminal
```bash
cd ~/Downloads/idempotent-ledger
git checkout main
git pull
git log --oneline -1
```
**Expected:** `Merge pull request #… from BoulosChaaya/p5/metrics`.

### 1.2 Add the monitor's password

The new `ledger_monitor` role needs its own password. Compose refuses to start without it.

### Terminal
```bash
grep -q '^LEDGER_MONITOR_PASSWORD=' .env || echo "LEDGER_MONITOR_PASSWORD=$(openssl rand -hex 24)" >> .env
chmod 600 .env
grep -c '^LEDGER_' .env
```
**Expected:** `5` (migrator, app, relay, projector, monitor).

### 1.3 Recreate the database (new role)

Roles are created only when the data volume is first created (`db/init/00-roles.sh`), so a new role means a fresh volume.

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
**Expected:** `Test Files  N passed (N)` with no `failed` (13 files at this PR). The new files are `monitor.test.ts` (the role can't read payloads or write) and `api-metrics.test.ts`.

```bash
./scripts/e2e-pipeline.sh
```
**Expected:** ends with `E2E PIPELINE PASSED`, as in session 1.

### 1.5 Metrics end to end

### Terminal
```bash
./scripts/metrics-check.sh
```
**Expected, in order:**
```
ok: 8 scrape targets up (api, 3 relays, projector, monitor, redpanda, prometheus)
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
**Send Claude the whole `== readings` block.** The two latency readings are your laptop's first p95s. `firing alerts` should be `none`.

### 1.6 Look at it

Open **http://127.0.0.1:9090** in the laptop's browser.

1. **Status → Targets:** 8 targets, all `UP`.
2. **Alerts:** the rules from `observability/prometheus/alerts.yml`, all green (`inactive`).
3. **Graph** (Query tab): paste each line, press Execute, switch to the Graph view.

```promql
sum by (outcome) (rate(ledger_transfer_requests_total[1m]))
sum(ledger_outbox_unsent_events)
ledger_partitions_owned
relay_partitions_owned
histogram_quantile(0.95, sum by (le) (rate(projector_event_lag_seconds_bucket[1m])))
db_pool_connections
```

### 1.7 Memory with everything running

### Terminal
```bash
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'
```
**Send Claude this table.** It's the memory budget with Prometheus and the monitor added.

---

## Part 2: Watch a relay die (F13) through Prometheus

The chaos scripts start from a wiped stack, which also stops Prometheus. So start Prometheus **after** the script's load begins, in a second terminal.

### Terminal 1
```bash
./scripts/chaos/F13-relay-dies.sh
```

### Terminal 2 (as soon as Terminal 1 prints `start load`)
```bash
cd ~/Downloads/idempotent-ledger
docker compose up -d --no-deps monitor prometheus
```
`--no-deps` stops Compose from re-running the migrate and topics jobs mid-scenario.

### Browser: http://127.0.0.1:9090, Graph tab, range 5m
```promql
relay_partitions_owned
```
**Expected shape:** three lines at 4. One relay's line stops when it's killed; the other two step up to 6 within seconds. That step is the takeover the script times.

```promql
max(ledger_outbox_oldest_unsent_age_seconds)
```
**Expected shape:** a short spike at the kill, back to near 0 after the takeover.

Then check the **Alerts** page: `TargetDown` for the killed relay goes pending, then firing after 15 s.

**Send Claude:** the script's `AUDIT …` block as usual, plus one sentence on what each graph did (or a phone photo of the screen). That becomes the evidence for this PR's result.

---

## Part 3: Stop

### Terminal
```bash
docker compose --profile test --profile chaos down -v
```
**Expected:** containers, network and volumes `Removed`, including `promdata`.

---

## If something goes wrong

| You see | Likely cause | Do |
|---|---|---|
| `required variable LEDGER_MONITOR_PASSWORD is missing` | step 1.2 skipped | run step 1.2 |
| `password authentication failed for user "ledger_monitor"` | old volume, role never created | step 1.3 (`down -v`) |
| `FAILED: 8 scrape targets up`, a relay shows `down` | relays from a test still stopping | wait 10 s and rerun `./scripts/metrics-check.sh` |
| `FAILED: projector group caught up on Kafka` | projector still catching up on the dv6 | rerun once; if it fails again, send Claude `docker compose logs projector --tail 50` |
| `port is already allocated` on 9090 | another Prometheus (Project 1?) running | `docker ps`, stop that stack |
| Prometheus page doesn't load | container not healthy yet | `docker compose ps prometheus`; wait for `healthy` |

## Upstream bug to report (optional, phone time)

The Kafka client crashes (SIGSEGV) when a consumer-group offset fetch returns a group-level error: `@confluentinc/kafka-javascript` 1.11.0, `src/common.cc`, `FromListConsumerGroupOffsetsResult` reads `partitionList->cnt` without a null check. The monitor works around it (decision 0011). Opening an issue at github.com/confluentinc/confluent-kafka-javascript with that file, function and the repro is a real open-source contribution, and the plan's "one real PR to an open-source project" could start there.

## Solo-developer limits (said plainly)
- There's no Alertmanager and no on-call: alerts are visible, not delivered. Real paging needs routing, a rota and a second person.
- Prometheus here is a single instance with 7 days of data. Production runs at least two, or ships data to remote storage.
- Prometheus's UI has no login. It's bound to 127.0.0.1 so only the laptop can reach it; anywhere else it would need a reverse proxy with auth and TLS.
