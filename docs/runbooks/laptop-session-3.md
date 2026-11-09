# Laptop session 3: Phase 5d load test (k6)

**Machine:** HP dv6 (i7-2630QM, 4 cores, 8 GB), Ubuntu, Docker Compose.
**Goal:** record this laptop's latency against arrival rate for `POST /transfers`, with the audit proving nothing went wrong under load.
**Time:** about 15 minutes, most of it the run itself (6 rates × 60 s, plus the stack and the audit).

Every command runs from `~/Downloads/idempotent-ledger`. Each step shows the expected output. If what you see differs, stop and send it to Claude.

Close Grafana, Jaeger and the operator page tabs before starting: the browser shares the laptop's CPU with what's being measured.

---

## 1. Get the merged code

### Terminal
```bash
cd ~/Downloads/idempotent-ledger
git checkout main
git pull
git log --oneline -1
```
**Expected:** `Merge pull request #… from BoulosChaaya/p5/k6`. No `.env` changes this time.

## 2. Rebuild and get k6

PR #35 changed the API, so its image needs rebuilding. k6 is a ready-made image (`ghcr.io/grafana/k6:2.3.0`), so it's pulled, not built.

### Terminal
```bash
docker compose --profile test --profile chaos build
docker compose --profile perf pull k6
docker compose --profile perf run --rm --no-deps k6 version
```
**Expected:** the last line is `k6 v2.3.0 (…)`.

## 3. The load test

### Terminal
```bash
./scripts/perf/run.sh
```
It starts a fresh stack, then for each rate (25, 50, 100, 200, 300, 400 transfers/s) runs k6 for 60 s and prints three lines, like:
```
rate 25/s target, 25/s achieved, 0 dropped
created …, failed 0, retries …, replays … (mismatches 0, unverified …)
transfer ms p50 … / p90 … / p95 … / p99 … / max …
```
At the end:
- `== results (numbers from this machine)`, followed by a table
- the audit, ending with `AUDIT PASSED`

**What the columns mean:**
- **Dropped above 0:** at that rate the laptop is past capacity.
- **Retries:** the API shedding load with 503s. Each retry reuses the same idempotency key, so nothing is doubled; the audit proves it.
- **Failed and replay mismatch** should be `0`.

### What to send Claude

You don't need to copy anything from the scrolling output. The script saves both parts to files, and its last line prints the exact `cat` command to run. The commands below do the same for the newest run, if that line has scrolled away.

### Terminal
```bash
RUN=$(ls -td perf-runs/*/ | head -1)
echo "$RUN"
cat "$RUN/results.md"
cat "$RUN/audit.txt"
```

**Send Claude everything those commands print.** It looks like this (the numbers will differ):

```
perf-runs/perf-20261110-031502/
| Target /s | Achieved /s | Dropped | p50 ms | p95 ms | p99 ms | max ms | Retries | Failed | Replay mismatch / unverified |
|---|---|---|---|---|---|---|---|---|---|
| 25 | 25 | 0 | … | … | … | … | 0 | 0 | 0 / 0 |
| … one row per rate … |
  waiting for outbox to drain and projection to catch up...
  caught up 0s after the load ended (consumer lag drain time)

  PASS  A1   sum of all entries (= 0)
  … one PASS or FAIL line per check …

  evidence (not pass/fail):
    projector applied: …
    …
AUDIT PASSED
```

- The first part (the table) is the **results**: one row per rate.
- The second part, from `waiting for outbox…` to `AUDIT PASSED` (or `AUDIT FAILED`), is the **audit block**. It's the same kind of block you sent for F13.

If the 400/s row shows `0` under **Dropped**, also tell Claude: the laptop wasn't saturated yet, and Claude will give you a higher range to run.

## 4. Stop

### Terminal
```bash
docker compose --profile test --profile chaos down -v
```
Evidence stays in `perf-runs/perf-<date>/` (k6 logs, one JSON per rate, `results.md`, `audit.txt`).

---

## If something goes wrong

| You see | Likely cause | Do |
|---|---|---|
| `pull access denied` or `not found` for `ghcr.io/grafana/k6` | network or registry hiccup | rerun `docker compose --profile perf pull k6` |
| `FAILED: k6 produced no result for rate …` | k6 crashed or couldn't reach the API | send Claude the last 30 lines of the `k6-r<rate>.log` it names |
| `k6 exit code 99` | a replay came back different: a real correctness problem | stop and send Claude the step's three lines and the log |
| `Insufficient VUs` warnings in a log | k6 hit its VU cap at that rate | expected past capacity: that's what "Dropped" counts |
| Laptop very slow or unresponsive at 400/s | 4 cores shared by k6 and the whole stack | wait for the step to finish (60 s plus drain); tell Claude |

---

## Results: Nov 9, 2026

Recorded in [docs/perf/results.md](../perf/results.md):
- **Run 1:** ceiling about 285 transfers/s, usable about 200/s (p99 58 ms), `AUDIT PASSED` with 57,620 transfers.
- **Run 2,** the pool doubled to 20: ceiling about 289/s, so the pool isn't the limit. `AUDIT PASSED` with 62,487 transfers.
