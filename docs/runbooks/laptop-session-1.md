# Laptop session 1: first local run and chaos scenarios

**Machine:** HP dv6 (i7-2630QM, 4 cores, 8 GB), Ubuntu, Docker Compose.
**Goal:** prove on your machine what CI proved on GitHub's, then break it on purpose.
**Time:** about 45 min for parts 1–4; each chaos scenario takes 2–5 min; the proof run takes about 15 min.

Every command runs from `~/Downloads/idempotent-ledger` unless stated. Each step shows the expected output. If what you see differs, stop and send it to Claude.

---

## Part 1: Get the code

### Terminal
```bash
cd ~/Downloads
git clone https://github.com/BoulosChaaya/idempotent-ledger.git
cd idempotent-ledger
git log --oneline -1
```
**Expected:** `Merge pull request #9 …` (or later). Use the same GitHub sign-in as for `sharded-rate-limiter`.

---

## Part 2: Secrets (`.env`)

Five Postgres passwords, generated randomly and never committed (`.env` is git-ignored).

### Terminal
```bash
cp .env.example .env
for v in POSTGRES_SUPERUSER_PASSWORD LEDGER_MIGRATOR_PASSWORD LEDGER_APP_PASSWORD LEDGER_RELAY_PASSWORD LEDGER_PROJECTOR_PASSWORD; do
  sed -i "s|^$v=.*|$v=$(openssl rand -hex 24)|" .env
done
chmod 600 .env
grep -c change-me .env
```
**Expected:** `0` (no placeholder left).

**Why hex:** these passwords sit inside `postgres://` URLs, where symbols would need escaping. `chmod 600` means only your user can read the file.

---

## Part 3: Build and start

### Terminal
```bash
docker compose --profile test --profile chaos build
```
**Expected:** ends with lines like `✔ Service api  Built`.

The first build is slow on the dv6, because it downloads Node packages and the native Kafka client. Note how long it takes. Later builds are cached.

```bash
docker compose up -d --wait --wait-timeout 240 redpanda api
```
**Expected:** `postgres Healthy`, `redpanda Healthy`, `migrate Exited` (this is correct: it runs once), `api Healthy`.

```bash
curl -s http://127.0.0.1:3000/health
```
**Expected:** `{"status":"ok","db":"ok"}`

---

## Part 4: Tests and pipeline (the phases run on your machine)

Run the tests **before** starting the relays: the relay tests need the 12 partitions free.

### Terminal
```bash
docker compose run --rm test
```
**Expected:** `Test Files  10 passed (10)` and `Tests  66 passed (66)`. The Kafka and pipeline tests run here too, because the test container can reach Redpanda.

```bash
./scripts/e2e-pipeline.sh
```
**Expected, in order:**
```
ok: 12 partitions, 1 owner each, 3 relays
ok: 21 transfers accepted
ok: outbox drained (0 unsent)
ok: projection = ledger for e2e accounts (A5, A7)
...
E2E PIPELINE PASSED
```

```bash
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'
```
**Send Claude this table.** It's the real memory budget with everything running (design estimate: about 2.5 GB).

---

## Part 5: Chaos scenarios

### How each scenario works
1. Run the script. It wipes the stack, starts it fresh, runs load, breaks something on a timer, then audits. No input needed while it runs.
2. At the end it prints `AUDIT PASSED` or `AUDIT FAILED: N check(s)`. **Send Claude the audit block and the load summary** (the 3 lines after `wait for load to finish`). Claude writes them into `docs/chaos/<scenario>.md` and opens that scenario's PR.
3. Evidence stays on your laptop in `chaos-runs/<run id>/`. If something fails, Claude may ask for `services.log` from there.

### Suggested order (stop whenever time runs out; any order works)

**Relays and Kafka first** (the newest code, so the most likely to surprise):
```bash
./scripts/chaos/F13-relay-dies.sh
./scripts/chaos/F09-redpanda-restart.sh
./scripts/chaos/F08-crash-after-publish.sh
./scripts/chaos/F14-split-brain.sh
./scripts/chaos/F16-relay-frozen.sh
./scripts/chaos/F15-join-rejoin.sh
./scripts/chaos/F07-relays-down.sh
./scripts/chaos/F10-missed-notify.sh
./scripts/chaos/F11-projector-killed.sh
```
**Then the ledger and API:**
```bash
./scripts/chaos/F01-deadlock.sh
./scripts/chaos/F02-overdraft-race.sh
./scripts/chaos/F03-lost-response.sh
./scripts/chaos/F04-duplicates-in-flight.sh
./scripts/chaos/F05-key-reuse.sh
./scripts/chaos/F06-api-killed.sh
./scripts/chaos/F12-pool-exhausted.sh
```
**Last, the plan's gate** (3 runs in a row; leave it running, about 15 min):
```bash
./scripts/chaos/PROOF.sh
```
**Expected at the end:** `run 1 PASSED`, `run 2 PASSED`, `run 3 PASSED`.

### Things to watch while a scenario runs
- **F09:** Redpanda is down for 20 s, longer than the relays' 10 s send timeout, so expect `publish_failed log lines` > 0 and still `AUDIT PASSED`.
- **F13, F16:** the scripts print `takeover took Ns`. That's your failover time. F16 is designed to be about 15 s.
- **F01:** phase A is *supposed* to fail audit A6. The verdict is the final `F01 RESULT`.
- **F08, F11, F14:** look for `projector duplicate` > 0 in the evidence lines. Seeing duplicates and still passing is the proof.
- **Every run:** the `outbox lag ms` line is your laptop's event delay. Compare it with F10's.

---

## Part 6: Stop

### Terminal
```bash
docker compose --profile test --profile chaos down -v
```
**Expected:** containers, network and volumes `Removed`. `-v` deletes the data; the next run starts fresh anyway.

---

## If something goes wrong

| You see | Likely cause | Do |
|---|---|---|
| `port is already allocated` on 3000 | Project 1 still running | `docker ps`, then stop that project's stack |
| Relay tests fail with `timed out waiting for: 6/6 split` | relays from Part 4 still running | `docker compose stop relay-1 relay-2 relay-3`, then rerun the tests |
| Build fails at `@confluentinc/kafka-javascript` | native module download blocked or failed | send Claude the last 30 lines of the build output |
| A script stops at `FAILED: <something> (after Ns)` | a step took longer than its timeout on the dv6 | send Claude that line plus `docker compose ps` |
| Laptop very slow, fan maxed | memory pressure | `docker stats`; send Claude the table |

## Solo-developer limits (said plainly)
- These scenarios simulate failures on one machine. They don't simulate a real network partition between hosts, disk failure, or a second human operator.
- All numbers are laptop numbers from synthetic load. The README will say so.
- The F14 split brain is produced by killing Postgres sessions from outside, which is the closest one machine gets to a real network cut.
