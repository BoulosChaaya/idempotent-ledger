# Load test results

Laptop numbers: HP dv6 (i7-2630QM, 4 cores, 8 GB), Docker Compose, k6 on the same machine. Recorded as they come; method in [README.md](README.md).

## Run 1: `perf-20261109-222456` (Nov 9, 2026)

`./scripts/perf/run.sh` with defaults: 6 rates × 60 s, observability stack off.

| Target /s | Achieved /s | Dropped | p50 ms | p95 ms | p99 ms | max ms | Retries | Failed | Replay mismatch / unverified |
|---|---|---|---|---|---|---|---|---|---|
| 25 | 24.9 | 0 | 15 | 22 | 24 | 68 | 0 | 0 | 0 / 0 |
| 50 | 49.7 | 0 | 11 | 16 | 18 | 62 | 0 | 0 | 0 / 0 |
| 100 | 99.5 | 0 | 9 | 11 | 14 | 64 | 0 | 0 | 0 / 0 |
| 200 | 195 | 0 | 10 | 19 | 58 | 190 | 0 | 0 | 0 / 0 |
| 300 | 287.3 | 444 | 720 | 980 | 1121.4 | 1298 | 0 | 0 | 0 / 0 |
| 400 | 285.3 | 6442 | 1250 | 1378.1 | 1427 | 1548 | 0 | 0 | 0 / 0 |

**Audit:** `AUDIT PASSED`, every check.
- 57,620 transfers applied for this run's keys = 201s the client counted (A3)
- 120 funding transfers (A3b)
- 115,480 entries, all projected (A5b), no duplicates
- no deadlocks; A8 = 1
- outbox lag p50 41 / p95 97 / max 296 ms
- the projection caught up 0 s after the last step

### What it shows

- **Ceiling: about 285 transfers/s on this laptop.** At 300/s and at 400/s, achieved throughput stopped at the same ~286/s. The closed-model chaos load reached the same figure in F13 run 2 (17,125 transfers in 60 s = 285/s). Two different load models agree on the capacity.
- **Below the ceiling, latency is flat and low:** p50 9–15 ms and p99 14–24 ms from 25 to 100/s. The slower first step (25/s) is most likely warm-up, since it's the first traffic the freshly started API sees.
- **The knee is between 200 and 300/s.**
  - **At 200/s (70% of the ceiling):** the median is unchanged, but the tail grows (p99 58 ms, max 190 ms). That's queueing starting.
  - **At 300/s (just above it):** p50 jumps to 720 ms, and k6 drops 444 arrivals.
  - This is the classic queueing curve: waiting time stays small until utilisation nears 100%, then climbs steeply. **Usable capacity here is about 200/s**, keeping p99 under 60 ms.
- **No 503s, even at 400/s.** k6 caps in-flight requests at one second's worth of arrivals (`maxVUs = rate`). At ~285/s × ~1.3 s ≈ 370 in flight, k6 hit that cap first, and the overload showed up as **dropped** arrivals (6,442 at 400/s), not as requests piling into the API. Latency stayed under the API's 2 s pool-wait limit, so it never had to shed load. A client with no cap would push latency past 2 s and get 503s, which the F12 chaos scenario covers.
- **Correctness held at and past capacity:** 0 failed, 0 replay mismatches, and every audit check passed with 57,620 transfers.
- **Why the chaos runs showed ~150 ms p50 and this shows ~10 ms:** the chaos load keeps 50 requests in flight at all times, which pins the system at its ceiling (40 always waiting for one of 10 DB connections, F13 run 3). An open-model load below capacity sees the real service time. Same system; the load model decides what the number means.

### Not measured in this run

- **What the ceiling is made of:** CPU (4 cores shared by k6, Postgres, Redpanda and Node) or the API's 10-connection pool. The observability stack was off so it wouldn't cost throughput (F13 run 3). Run 2 tests the pool.

## Run 2: pool doubled (Nov 9, 2026)

`DB_POOL_MAX=20 RATES="200 250 300 350" ./scripts/perf/run.sh`: one variable changed from run 1, the API's connection pool from 10 to 20.

| Target /s | Achieved /s | Dropped | p50 ms | p95 ms | p99 ms | max ms | Retries | Failed | Replay mismatch / unverified |
|---|---|---|---|---|---|---|---|---|---|
| 200 | 198.8 | 0 | 10 | 55 | 231 | 680 | 0 | 0 | 0 / 0 |
| 250 | 248.7 | 0 | 12 | 35 | 76 | 301 | 0 | 0 | 0 / 0 |
| 300 | 288.5 | 319 | 734 | 1013 | 1186.2 | 1712 | 0 | 0 | 0 / 0 |
| 350 | 290.2 | 3198 | 1055 | 1271 | 1480 | 1914 | 0 | 0 | 0 / 0 |

**Audit:** `AUDIT PASSED`, every check.
- 62,487 transfers = 201s counted (A3)
- 125,134 entries, all projected once
- no deadlocks; A8 = 1
- outbox lag p50 49 / p95 200 / max 935 ms

### What it shows

- **The pool isn't the ceiling.** Doubling it moved peak throughput from ~286/s to ~289/s, about 1%, which is within run-to-run noise. Something else saturates at ~285–290/s on this laptop. The run rules out the pool; it doesn't name the cause. The likely candidates:
  - the single API process (Node runs JavaScript on one core)
  - the 4 cores shared by everything, k6 included
  - Postgres committing to the laptop's disk
- **Keep the pool at 10.** Twice the connections bought no throughput. They cost Postgres memory, and more transactions run at once on the same 20 hot accounts.
- **250/s ran cleanly** (p99 76 ms). Run 1 didn't test 250/s, so this isn't a comparison.
- **The 200/s row is worse than in run 1** (p99 231 ms against 58 ms). It's also the first step of this run, the first traffic a freshly started API saw. In run 1 the first step (25/s) was also slower than the steps right after it (p50 15 ms against 9–11 ms), and here the next step, at a *higher* rate, has the better tail. So a cold start affects whichever rate goes first, and this row can't be compared with run 1's 200/s.
- **Method fix this exposed:** the first step absorbs the cold start. `scripts/perf/run.sh` should run an unrecorded warm-up step before the recorded rates.
