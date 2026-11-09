# 0015 — k6 with an open (arrival-rate) model, one rate per run, audited afterwards

- **Choice:** k6 v2.3.0 (`ghcr.io/grafana/k6:2.3.0`), the `constant-arrival-rate` executor, stepped through a list of rates by `scripts/perf/run.sh`, one k6 run per rate, then the chaos audit over the whole run.
- **Alternatives:**
  - **Reuse the chaos load generator.** It's a closed model (N workers), built to keep pressure on during faults, not to measure latency. A slow server slows its clients, so it under-reports latency (coordinated omission).
  - **One k6 run with `ramping-arrival-rate`.** That's one summary over all rates. Separate runs give clean percentiles per rate, and fresh accounts per step.
  - **autocannon / wrk2.** Fine HTTP benchmarkers (wrk2 is also open-model), but scripting per-request idempotency keys, retries with the same key, and replay checks is natural in k6's JavaScript. k6 is also the tool the plan names.
  - **Latency thresholds as pass/fail.** Not used. Latency is what's being measured on one specific laptop, and the only thresholds are correctness (`replay_mismatch == 0`).
- **Why:**
  - **The open model answers the real question**: what happens to latency when traffic arrives faster.
  - **The audit afterwards means the load test also proves correctness under load.** A run that's fast but applied a transfer twice fails.
  - **The client is a correct client:** same-key retries on 503 and timeouts, and a `gracefulStop` longer than the worst retry chain. k6 never cuts off an iteration whose transfer might have committed, so "transfers in the database = 201s counted" holds even far past capacity. That was checked before merging.
- **Verified against the pinned version** (k6 v2.3.0 source, not from memory):
  - executor config keys: `rate`, `timeUnit`, `duration`, `preAllocatedVUs`, `maxVUs`, `gracefulStop`
  - `k6/execution` `scenario.iterationInTest`
  - `k6/metrics` `Trend(name, isTime)` and `Counter`
  - http params: `headers`, `tags`, `timeout`, `responseCallback`, `http.expectedStatuses`
  - response header keys are canonicalised (`Idempotent-Replayed`)
  - `handleSummary` data shape: `metrics[name].values` keyed by `summaryTrendStats` (`med`, `p(95)`, `count`), and `state.testRunDurationMs`
  - threshold syntax `count==0`
  - `K6_NO_USAGE_REPORT`
  - the image tag scheme (`ghcr.io/grafana/k6:<version without v>`)
  - v2.0.0's breaking changes: none of the removed features are used
  - The script was run with the k6 v2.3.0 release binary against the API before pushing.
- **Cost:**
  - k6 runs on the same laptop as the system, so it takes CPU from what it measures (named in the results).
  - Each VU is a JS runtime, so `maxVUs` is capped at one second's worth of arrivals. Beyond that the run reports dropped iterations, which is the honest signal of saturation.

References: https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/ · https://github.com/grafana/k6/blob/v2.3.0/release%20notes/v2.0.0.md · https://www.youtube.com/watch?v=lJ8ydIuPFeU
