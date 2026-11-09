# Load testing: latency against offered load (Phase 5d)

**Question:** how does `POST /transfers` latency grow as more transfers arrive per second, and where does this machine stop keeping up? Correctness is checked at the end of the same run.

Numbers recorded here are **laptop numbers** (HP dv6, i7-2630QM, 4 cores, 8 GB), with k6 on the same machine as the system, all synthetic load.

## Method

```bash
./scripts/perf/run.sh                       # default: 25 50 100 200 300 400 transfers/s, 60 s each
RATES="300 350 400" STEP_S=60 ./scripts/perf/run.sh   # zoom in on a range
```

1. Fresh stack (as the chaos scenarios): API, Postgres, Redpanda, 3 relays, the projector. The observability stack is **off** unless `OBSERVE=1`; on the dv6 it costs about a quarter of the throughput (F13, run 3).
2. **A warm-up step,** 50/s for 30 s by default. It isn't recorded, but its transfers are audited like the rest. A freshly started API is slower for its first traffic, so without this the first recorded rate absorbed the cold start (results run 2).
3. **One k6 run per rate** ([`scripts/perf/transfers.js`](../../scripts/perf/transfers.js), k6 v2.3.0, `ghcr.io/grafana/k6:2.3.0`):
   - **Open model:** the `constant-arrival-rate` executor starts that many transfers per second, whether or not earlier ones finished.
   - **New accounts per step:** each step creates 20 accounts and funds each once.
   - **Random pairs:** each transfer moves 1–999 cents between two of those accounts.
   - **Retries:** a timeout, network error or 503 is retried with the **same idempotency key** (up to 8 attempts, jittered backoff), as a correct client must.
   - **Replays:** 10% of transfers are sent again with the same key. The replay must come back 201, marked `Idempotent-Replayed: true`, with an identical body.
4. Between steps, the script waits for the outbox to drain.
5. At the end, the chaos audit runs over the whole run: money conserved, every 201 applied exactly once, projection = ledger, A8.

### What's measured, per rate

| Column | Meaning |
|---|---|
| Achieved /s | Transfers k6 actually started per second. Below the target means k6 ran out of VUs. |
| Dropped | Iterations k6 couldn't start: every VU was still busy. Above zero means the system is saturated at that rate. |
| p50 / p95 / p99 / max | `transfer_ms`: time from the first send to a definitive answer, **retries included**, which is what a calling service waits. |
| Retries | 503s and timeouts retried. Each is the API shedding load (bounded pool, F12), never a lost transfer. |
| Failed | No 201 after 8 attempts. Expected 0. |
| Replay mismatch / unverified | Mismatch: a definitive replay answer that differed, which would be a correctness bug (the run fails). Unverified: the replay itself was shed with a 503 or timed out. |

## Why an open model

The chaos load generator is **closed**: 50 workers, each waiting for its answer before sending the next. When the server slows down, the client slows down with it, so it sends less and the latency it records stays flattering. This is **coordinated omission** (Gil Tene). Real callers don't wait for each other.

With an **open** model, arrivals keep coming at the set rate:
- below capacity, latency stays flat;
- near capacity, it rises as requests queue (for the 10-connection DB pool, F12);
- past capacity, k6 records dropped iterations and the API answers 503 retryable.

The rate where p99 bends upwards is this machine's usable capacity.

Locally, against a Postgres without the pipeline, the harness was checked at a rate far past capacity:
- the transfers counted equalled the transfers in the database
- 0 replay mismatches
- dropped iterations and retries reported, not hidden

## Caveats

- **k6 shares the machine.** On 4 cores it competes with Postgres, Redpanda and Node, so the numbers describe the laptop as a whole, not the service in isolation. A second machine would separate them; this project has one.
- **Random pairs over 20 accounts per step:** at high rates, two transfers often touch the same account and wait for its row lock. That contention is real for hot accounts; with thousands of accounts there'd be less.
- **One run per rate.** Treat differences of a few milliseconds as noise.
- **Synthetic traffic only.** No real users.

## Results

Recorded from laptop runs, never estimated in advance: see [results](results.md).

References: k6 open and closed models (https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/) · constant-arrival-rate (https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/) · Gil Tene, "How NOT to Measure Latency" (https://www.youtube.com/watch?v=lJ8ydIuPFeU) · Little's law (VUs needed = rate × time per iteration)
