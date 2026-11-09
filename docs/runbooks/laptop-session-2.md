# Laptop session 2: Phase 5 observability

**Machine:** HP dv6 (i7-2630QM, 4 cores, 8 GB), Ubuntu, Docker Compose.
**Goal:** run PRs 5a (metrics), 5b (Grafana), 5c (tracing) and 5e (operator page) on your machine, then watch the system fail through its own signals instead of audit SQL.
**Time:** Part 1 about 40 min, Part 2 about 10 min, Part 3 a minute.

Every command runs from `~/Downloads/idempotent-ledger`. Each step shows the expected output. If what you see differs, stop and send it to Claude.

This runbook grows by one part per PR (5d k6 and 5f game day come later).

---

## Part 1: Metrics, Prometheus, Grafana and tracing

### 1.1 Get the merged code

### Terminal
```bash
cd ~/Downloads/idempotent-ledger
git checkout main
git pull
git log --oneline -1
```
**Expected:** `Merge pull request #… from BoulosChaaya/p5/dashboard`. If it names an earlier `p5/…` branch, the latest PR isn't merged yet: stop and tell Claude.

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

Roles are created only when the data volume is first created (`db/init/00-roles.sh`), so a new role means a fresh volume. The same goes for Grafana's admin password: Grafana stores it on first start. (Migration 0006, the outbox's new `trace_parent` column, would apply to an old volume too; the new role is what forces the reset.)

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
**Expected:** `Test Files  N passed (N)` with no `failed` (16 files). The new ones:
- `monitor.test.ts`: the monitor's role can't read payloads or write, and a Kafka child killed with SIGSEGV is replaced
- `api-metrics.test.ts`
- `observability-config.test.ts`: every panel and alert queries a metric that exists
- `tracing.test.ts`: the outbox stores the transfer's trace context (and nothing when tracing is off); a caller can't force sampling
- `list-endpoints.test.ts`: the dashboard's two read-only lists, newest first, bounded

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

### 1.7 The operator page

### Terminal
```bash
./scripts/dashboard-check.sh
```
**Expected:** every line `ok:`, ending with `DASHBOARD CHECK PASSED`. The build in 1.3 now includes the dashboard image (`next build`), likely its slowest part on the dv6; tell Claude roughly how long 1.3's build took.

Open **http://127.0.0.1:3002**. One page, refreshing every 5 s:
- **Money:** ledger sum `0.00`, firing alerts `0`.
- **Pipeline:** outbox unsent and Kafka lag near 0, partitions owned `12 / 12`.
- **Balances:** each account's ledger balance beside the projection's, most saying `in sync`. Accounts from the tests may say `not projected yet` (their events went to a fake publisher).

**Send Claude:** a phone photo of the page.

### 1.8 Follow one transfer through the system (tracing)

### Terminal
```bash
./scripts/trace-check.sh
```
**Expected, ending with:**
```
ok: transfer accepted, trace id <32 hex characters>
   ledger-api,ledger-projector,ledger-relay transfer=1 send=2 process=2 spans=… orphans=1
ok: one trace spans api → relay → projector (2 sends, 2 processes)
== readings
   open: http://127.0.0.1:16686/trace/<trace id>
TRACE CHECK PASSED
```
`orphans=1` is correct: the root span's parent is the script itself, which isn't a traced service.

Open the printed link in the laptop's browser (Jaeger). You'll see one waterfall:
- `POST /transfers` → `ledger.transfer` → about 13 `pg.query` spans (the whole transaction, one line per SQL statement)
- two `send ledger.entries` spans (relays, one per entry)
- two `process ledger.entries` spans (projector)

**Send Claude:** a phone photo of that waterfall, and the gap you see between `ledger.transfer` ending and the first `send` starting. That gap is the outbox wait.

The script leaves tracing on. Part 3's `down -v` turns it off again.

### 1.9 Memory with everything running

### Terminal
```bash
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'
```
**Send Claude this table.** It's the memory budget with the monitor, Prometheus, Grafana, Jaeger and the operator page added.

---

## Part 2: Watch a relay die (F13) on the dashboard

`OBSERVE=1` makes any chaos script start the monitor, Prometheus, Grafana, the operator page and Jaeger with its fresh stack, with 5% of transfers traced. At the end it lists every alert that fired while the load ran.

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
- **Operator page** (http://127.0.0.1:3002, no login): "Partitions owned" drops below 12 at the kill and returns; "Oldest unsent" bumps; balances show `N behind` briefly, then `in sync`. "Ledger sum" stays `0.00` throughout.
- **Jaeger** (http://127.0.0.1:16686), after the run: Service `ledger-api`, Find Traces. Sort by longest: the slowest sampled transfers are the ones whose events waited for the takeover, so open one and look for the gap before its `send` spans.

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
**Expected:** containers, network and volumes `Removed`, including `promdata` and `grafana`. Jaeger keeps traces in memory only, so they go with its container.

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
| `FAILED: one trace spans api → relay → projector` | relays or projector still restarting with tracing on | rerun `./scripts/trace-check.sh` once; if it fails again, send Claude the last `   ledger-…` line it printed |
| `port is already allocated` on 16686 | another Jaeger running | `docker ps`, stop it |
| `port is already allocated` on 3002 | another app on that port | `docker ps`, stop it |
| Operator page shows `unavailable` on the pipeline stats | Prometheus or the monitor not up | `docker compose up -d --wait monitor prometheus`, then reload |
| `kafka_worker_exited` in the monitor's logs | the Kafka client's native crash (decision 0011), contained | nothing to do; tell Claude how often it shows |

## Upstream bug (reported)

The Kafka client's offset-fetch segfault (decision 0011) is tracked upstream in confluentinc/confluent-kafka-javascript issue #374. Your comment there (Nov 8, 2026) added the cause and the fix. If a maintainer replies, bring it to Claude.

## Solo-developer limits (said plainly)
- There's no Alertmanager and no on-call: alerts are visible, not delivered. Real paging needs routing, a rota and a second person.
- Prometheus here is a single instance with 7 days of data. Production runs at least two, or ships data to remote storage.
- Prometheus's UI has no login, and Grafana has one shared admin account. Both are bound to 127.0.0.1, so only the laptop can reach them. Anywhere else they'd need a reverse proxy with TLS and per-person accounts.

---

## Results: Nov 9, 2026 (HP dv6, laptop numbers)

Run from `main` at PR #34 (5a, 5b, 5c, 5e merged).

**Build (1.3):** about 824 s (~14 min) for `docker compose --profile test --profile chaos build`, all images including the operator page's `next build`. CI builds the same set in 97 s.

**Tests:** `Test Files 16 passed (16)`, `Tests 99 passed (99)`, 33.6 s. That includes the Redpanda tests the dev workspace skips.

**Pipeline:** `E2E PIPELINE PASSED` (21 transfers, projection = ledger, 4/4/4 partitions per relay).

**Metrics check (1.5):** every line `ok`.

| Reading | Value |
|---|---|
| API p95, POST /transfers (light traffic) | 24.5 ms |
| Write → projected p95 (light traffic) | 83 ms |
| Projection lag | 192 entries (test fixtures; see 1.5) |
| Firing alerts | none |

**Operator page (1.7):** `DASHBOARD CHECK PASSED`. The page showed ledger sum 0.00, 12 / 12 partitions owned, and Kafka lag 0.

**One traced transfer (1.8):** one trace in Jaeger, 3 services, 20 spans, 127 ms end to end.
- `POST /transfers` took 26 ms. Inside it, `ledger.transfer` took 19.6 ms: 13 SQL statements from 0.2 to 3.3 ms each, the longest being COMMIT at 3.3 ms.
- **Outbox wait:** the first relay `send` started about 7 ms after the transaction ended, and the second about 22 ms after. The two entries belong to two accounts, so two outbox partitions, each woken separately.
- The two `send` spans took 10.5 and 6.7 ms. The projector's `process` spans took 55.4 and 13.7 ms; the first was likely its first batch after restarting with tracing on.
- Jaeger marks the trace "Incomplete" because the root's parent is the script's own made-up span. That's the expected `orphans=1`.

**Memory with everything running, idle (1.9):** about 1.3 GB in total.

| Container | Memory |
|---|---|
| grafana | 580 MiB |
| redpanda | 214 MiB |
| prometheus | 80 MiB |
| api | 73 MiB |
| dashboard | 67 MiB |
| postgres | 53 MiB |
| projector | 50 MiB |
| relay-1, relay-2, relay-3 | 46, 47, 45 MiB |
| monitor | 45 MiB |
| jaeger | 19 MiB |

Grafana alone is 44% of the stack's memory. On the dv6's 8 GB that's affordable, and it only runs with `OBSERVE=1` or `metrics-check.sh`.

**F13 observed (Part 2):** `AUDIT PASSED`; the only alert was `TargetDown` for the killed relay. The monitor logged `kafka_worker_exited` once (`grep -c` on the run's `services.log`), at the start of the run, when the stack was fresh. That's the same moment the Kafka client's offset-fetch crash first showed in CI (decision 0011): the child process died, the monitor replaced it, and the run's metrics carried on. The "Monitor sources" panel shows the restart. Full numbers, dashboard readings, and the comparison with the unobserved run are in [F13-relay-dies.md](../chaos/F13-relay-dies.md), run 3.

**Findings fixed in PR "Laptop session 2 findings"** (branch `p5/display-fixes`):
- accounts with no entries showed as "not projected yet"
- the p95 stat said "no data" when idle
- the operator page's polling flooded Jaeger
- readings printed as raw floats
- the event-loop lag floor (~10 ms) is the client's sampling resolution, now noted on its panel
