# Observability design (Phase 5)

Phases 0–4 proved the ledger survives 16 failure modes, but every proof came from audit SQL run **after** the fact. Phase 5 makes the system's state visible **while** it runs: what's happening, where it's stuck, and whether the money invariants still hold.

All numbers are laptop numbers (HP dv6, i7-2630QM, 8 GB) from synthetic load.

## 1. What it must answer

| Question | Signal | Where it comes from |
|---|---|---|
| Is the API healthy, and how fast? | request rate, errors, latency per route (RED) | API `/metrics` |
| Is the API about to shed load (F12)? | DB pool total / idle / **waiting** | API `/metrics` |
| What did clients get back? | transfers by outcome, replays separately | API `/metrics` |
| Is the outbox draining? | unsent rows and oldest unsent age, per partition | monitor |
| Do all 12 partitions have exactly one owner (A8)? | partitions owned, max owners per partition, live relays | monitor |
| Is the projector keeping up? | entries not yet projected; Kafka consumer lag per partition | monitor |
| How long from transfer to projected balance? | end-to-end lag histogram | projector `/metrics` |
| Is money conserved (I1)? | sum of all balances | monitor |
| Is each relay doing work? | published, marked, fenced, publish failures, session resets | relay `/metrics` |
| Is Redpanda healthy? | broker metrics | Redpanda `/public_metrics` (prebuilt) |

## 2. Plan: one PR per piece, tested on the laptop as each lands

| PR | Branch | What | Laptop check |
|---|---|---|---|
| 5a | `p5/metrics` | Prometheus metrics in every process, the monitor exporter, Prometheus with alert rules | `./scripts/metrics-check.sh` |
| 5b | `p5/grafana` | Grafana, provisioned as code: one dashboard for the pipeline; `OBSERVE=1` for chaos runs | `OBSERVE=1` F13, watched on the dashboard |
| 5c | `p5/tracing` | OpenTelemetry traces: API → outbox row → relay → Redpanda → projector, one trace per transfer; Jaeger | `./scripts/trace-check.sh`, then one transfer followed in Jaeger |
| 5d | `p5/k6` | k6 open-model load test, latency per arrival rate, audited afterwards ([docs/perf](perf/README.md), decision 0015) | `./scripts/perf/run.sh`, numbers into `docs/perf/results.md` |
| 5e | `p5/dashboard` | Thin Next.js dashboard: balances (ledger beside projection), recent transfers, outbox and consumer lag | `./scripts/dashboard-check.sh`, then open it during an `OBSERVE=1` run |
| 5f | `p5/game-day` | Game day: a script breaks something at random; find it from dashboards and logs only; incident report | the game day itself |

README, runbook and demo video close the phase, written only from measured results.

## 3. Metrics: how each process exports them

```mermaid
flowchart LR
  subgraph host["laptop (127.0.0.1 only)"]
    you["browser"]
  end
  subgraph net["Compose network (not published)"]
    api["api :3000<br/>metrics :9464"]
    r1["relay-1 :9464"]
    r2["relay-2 :9464"]
    r3["relay-3 :9464"]
    proj["projector :9464"]
    mon["monitor :9464"]
    rp["redpanda :9644"]
    pg[("postgres")]
    prom["prometheus :9090"]
  end
  you -- "3000 (API)" --> api
  you -- "9090 (UI)" --> prom
  prom -- "scrape every 5 s" --> api & r1 & r2 & r3 & proj & mon & rp
  mon -- "ledger_monitor (read-only)" --> pg
  mon -- "admin: offsets" --> rp
```

- **Client:** `@prometheus-io/client`, the Prometheus project's Node client (decision 0010).
- **One registry per process**, created in `src/metrics/metrics.ts`. Every series carries `service="api"` (or relay, projector, monitor), and Prometheus adds `job` and `instance`.
- **Metrics on their own port (9464), never published to the host.** The API port is reachable from the host; metrics show pool sizes, error rates and partition ownership, which no client should read. Only Prometheus, on the internal network, scrapes them.
- **API:** one Fastify `onResponse` hook (`src/metrics/api-metrics.ts`) records latency per **route template** (`/accounts/:id`, never `/accounts/42`) and maps `POST /transfers` status codes to business outcomes. No controller code knows metrics exist.
- **Relays and projector:** they already keep `stats` counters for tests and chaos logs. `mirrorCounter` exports those at scrape time, so the relay and projector logic is unchanged. The projector gets one small seam (`ProjectorObserver`) for its two histograms.
- **The end-to-end SLI:** `projector_event_lag_seconds`, from the ledger transaction that wrote an entry to the projector applying it. It covers outbox wait, relay, Redpanda and projector in one number. It's measured from `created_at`, the transaction's start time, so it includes the transaction itself (milliseconds). Writer and projector share one clock here; across machines it would include clock skew.

### Cardinality rules

Every label value comes from a small fixed set: route templates, status codes, 12 partition numbers, a handful of outcomes. Never an account id, idempotency key, transfer id or raw URL: each new value is a new time series, and unbounded labels are the most common way to take Prometheus down.

## 4. The monitor: signals no single service can report about itself

`src/monitor/` is a small exporter with its own read-only DB role (decision 0011). It exists because the most important questions are about **the system**, and the processes that could answer them are the ones that fail:

- **Outbox backlog and age per partition.** When every relay is down (F07), relays report nothing. Backlog has to be read from the database by something else.
- **Partition ownership** from `pg_locks`, the same query the chaos audits use for A8, now continuous.
- **Projection lag**, per account then summed: `entry_seq − last_seq` for each ledger account (never below 0), joined to the projection. Plain totals (`SUM(entry_seq) − SUM(last_seq)`) would let one account's lag cancel against another row's excess and hide real lag behind a zero; the first CI run showed exactly that, a reading of −137 caused by test fixtures. It reads one row per account, not the entry history.
- **Kafka consumer lag** per partition: log end offset minus the `projector` group's committed offset, via the Kafka admin API.
- **Invariants as numbers:** sum of all balances (I1), and the projector's durable counters.

**Kafka offsets are read in a child process.** The Kafka client's native offset fetch segfaults when the group coordinator returns an error (decision 0011). That happens during a Redpanda restart or before the offsets topic exists, which is when the monitor matters most. The child can crash; the monitor counts it (`monitor_kafka_worker_restarts_total`), reports Kafka as down for that scrape, and starts a new child after a backoff.

**Failure behaviour:** each scrape runs one snapshot, shared by every gauge and cached for 1 s. Each source gets 3 s, inside Prometheus's 4 s scrape timeout, so a hung Kafka can't fail the whole scrape. A source that fails **removes** its series and sets `monitor_source_up{source}` to 0: a gap that looks like a problem, not stale numbers that look healthy.

## 5. Alerts

Rules live in `observability/prometheus/alerts.yml`. There is no Alertmanager on the laptop, so nothing pages anyone; firing alerts show on Prometheus's Alerts page (and on the Grafana dashboard in 5b). Each rule maps to an invariant or a chaos scenario:

| Alert | Fires when | Maps to |
|---|---|---|
| LedgerSumNotZero | sum of balances ≠ 0, one sample | I1 |
| PartitionOwnedTwice | any partition has > 1 lock holder | A8, F14 |
| ProjectionBalanceMismatch | a **new** balance mismatch in 5 min | projector correctness |
| PartitionsUnowned | < 12 owned for 30 s | F07, F13, F16 |
| OutboxStalled | oldest unsent row > 30 s, for 30 s | F07, F09 |
| ProjectionLagging | > 1,000 entries behind for 1 min | F11, projector throughput |
| TransfersRetryable | > 1 transfer/s answered 503 for 30 s | F12, Postgres down |
| TargetDown, MonitorSourceDown | a scrape target or a monitor source is down | any process crash |

Correctness alerts fire on one sample (`for` omitted): one bad sample is already a bug. Availability alerts wait (`for: 30s`) so a single slow scrape doesn't fire them.

## 6. Security choices

- **Least privilege for the monitor:** column-level `SELECT` only (`migration 20261108000005`). It can't read transfers, entries, idempotency keys, stored responses or event payloads. The role is read-only (`default_transaction_read_only`), every statement is cut off at 2 s, and idle sessions at 60 s. The tests prove all three (`test/monitor.test.ts`).
- **Nothing new published to the internet:** Prometheus's UI binds to `127.0.0.1:9090` only. The metrics ports aren't published at all.
- **Prometheus without its dangerous endpoints:** no `--web.enable-lifecycle` (HTTP shutdown/reload) and no `--web.enable-admin-api` (HTTP data deletion).
- **Pinned images and versions:** `prom/prometheus:v3.16.0`; the client library at an exact version in `package.json`.
- **Config checked in CI:** `promtool check config` validates the scrape config and every alert rule before anything runs.

## 7. What this does not do

- **No long-term storage or high availability.** One Prometheus, 7 days or 1 GB, whichever comes first. Production would run at least two Prometheus servers, or ship to remote storage.
- **No paging.** A real on-call needs Alertmanager routing and a human rota; that's a team, not a solo laptop.
- **No Postgres internals yet** (buffer hit rate, WAL, vacuum). `postgres_exporter` adds them if a scenario needs them.
- **No auth on Prometheus's UI.** It's reachable from the laptop only. Exposed anywhere else, it would need a reverse proxy with auth and TLS.

## 8. Grafana: one dashboard, defined in git (PR 5b, decision 0012)

**http://127.0.0.1:3001**, user `admin`, password `GRAFANA_ADMIN_PASSWORD` from `.env`. One dashboard, **Ledger pipeline**, read top to bottom in the order you'd debug:

| Row | Panels | Answers |
|---|---|---|
| Correctness | ledger sum, max owners per partition, new balance mismatches, partitions owned, relays live, firing alerts | "Is anything wrong right now?" Green/red at a glance. |
| Pipeline | outbox unsent per partition, oldest unsent age, partitions per relay, write → projected p50/p95/p99, projection lag, Kafka lag | "Where is the event stuck?" |
| API | transfers by outcome, POST /transfers p50/p95/p99, DB pool, 5xx by route | "What are clients seeing?" |
| Relays and projector | published per relay; publish failures, fenced batches, session resets; projector results; batch time | "Which component is struggling?" |
| Processes | scrape targets up, event-loop lag, memory, monitor sources | "Is a process dead or starved?" |

- **Provisioned, not clicked together.** The data source (`observability/grafana/provisioning`) and the dashboard JSON (`observability/grafana/dashboards`) are mounted read-only and reviewed in PRs. The UI can't save over them, so the dashboard on the laptop is always the one in git.
- **Tested.** `test/observability-config.test.ts` extracts every metric name from every panel and alert rule and fails if the code doesn't export it. Prometheus doesn't error on an unknown metric name: a renamed metric would otherwise turn a panel into "no data" and silently switch off an alert.
- **Locked down for a laptop:** no sign-up, no anonymous access, port bound to 127.0.0.1, and no calls home (usage stats, update checks, news feed, avatars all off). `metrics-check.sh` checks that an unauthenticated request gets 401, and passes the password to curl through a file descriptor rather than the command line.
- **Watching chaos runs:** `OBSERVE=1 ./scripts/chaos/<scenario>.sh` starts the monitor, Prometheus and Grafana with the fresh stack. After the audit, the script lists every alert that fired while the load ran (`alerts-fired.txt`). Plain runs stay unobserved, so their numbers remain comparable with the Phase 4 evidence.

## 9. Tracing: one trace per transfer, across two hand-offs no library sees (PR 5c, decision 0013)

Metrics say *that* the pipeline is slow; a trace says *where*, for one specific transfer. Jaeger UI: **http://127.0.0.1:16686**.

```mermaid
flowchart LR
  client["client<br/>(optional traceparent)"] --> http["api: POST /transfers<br/>(HTTP instrumentation)"]
  http --> tx["api: ledger.transfer<br/>+ every SQL query (pg instrumentation)"]
  tx -- "outbox.trace_parent<br/>(Postgres row)" --> send["relay: send ledger.entries<br/>PRODUCER, one per entry"]
  send -- "Kafka header traceparent" --> proc["projector: process ledger.entries<br/>CONSUMER, one per entry"]
  proc -. "link" .- batch["projector: projector.apply_batch<br/>+ its SQL (own trace)"]
```

- **The two hops no instrumentation covers are done by hand** (`src/telemetry/propagation.ts`):
  - The transfer stores its span's W3C `traceparent` in the outbox row, in the same transaction.
  - The relay starts a PRODUCER span as that context's child, and sends its own context as the Kafka message's `traceparent` header.
  - The projector starts a CONSUMER span from the header.
  - Result: one trace per transfer, API to projection, with nothing orphaned (`scripts/trace-check.sh` checks exactly that).
- **The batch is linked, not parented.** The projector applies up to 200 messages in one transaction, which has 200 parents. OpenTelemetry records fan-in with **links**: `projector.apply_batch` is its own trace, linked to every message's span, and its SQL nests under it.
- **Off by default, zero cost off.** With `OTEL_EXPORTER_OTLP_ENDPOINT` unset, no SDK starts, the API calls are no-ops, and the outbox column stays NULL (`test/tracing.test.ts` checks both states). `OBSERVE=1` chaos runs and `trace-check.sh` turn it on.
- **Sampled per trace, consistently.** The decision is a function of the trace id (`TraceIdRatioBased`), so the API, relay and projector all keep or all drop the same transfer. OBSERVE runs sample 5% (`TRACE_SAMPLE_RATIO`), so tracing doesn't change what a chaos scenario measures.
- **Security:**
  - **The caller's sampling flag is ignored.** A client sending `sampled` can't force every request to be traced, which would be a cheap way to flood the backend.
  - **No baggage propagation:** caller-supplied baggage would otherwise be stored in the outbox and forwarded to every downstream service.
  - **No values in spans:** bind values are off in the pg instrumentation, and spans carry no amounts, account ids or idempotency keys.
  - **Checked at the database:** the outbox column has a CHECK constraint for the exact traceparent format.
- **Laptop-bounded:** Jaeger keeps traces in memory, capped at 20,000 (the upstream default is 100,000). The SDK's export queue is bounded and drops when full, so a dead Jaeger can never block a transfer.
- **What it doesn't do:** no tail-based sampling (keep the slow or failed traces, drop the rest), which needs a collector tier between services and Jaeger. Production would add one; here services export straight to Jaeger.

## 10. The operator dashboard: one page, read-only (PR 5e, decision 0014)

**http://127.0.0.1:3002**. Grafana answers "how is the system behaving over time". This page answers what an operator or a reviewer asks first: **is the money right, is the pipeline flowing, what just moved?**

| Section | Shows | From |
|---|---|---|
| Money | ledger sum (must be 0.00), firing alerts | Prometheus (monitor) |
| Pipeline | outbox unsent and oldest age, partitions owned, Kafka lag, projection lag, write → projected p95 | Prometheus (monitor, projector) |
| Balances | newest 20 accounts: ledger balance **beside** the projection's, with "in sync", "N behind" or "MISMATCH" | `GET /accounts` |
| Recent transfers | newest 20 | `GET /transfers` |

```mermaid
flowchart LR
  browser["browser<br/>(127.0.0.1:3002)"] -- "HTML only, same origin" --> next["dashboard: Next.js 16 server<br/>(Server Components)"]
  next -- "GET /accounts, /transfers" --> api["ledger API"]
  next -- "PromQL instant queries" --> prom["Prometheus"]
```

- **A backend-for-frontend.** The page is rendered on the Next server for every request. The browser gets HTML from one origin and never talks to the API or Prometheus, which stay unpublished internals. `server-only` makes the build fail if the data code is ever imported into a client component.
- **Read-only, end to end:**
  - The page has no forms, mutations or server actions.
  - The two new API endpoints only read, and are bounded: `limit` 1–100, unknown parameters rejected with 400.
  - `GET /transfers` uses a new index on `(created_at, id)` (migration 0007), so a refresh every 5 s never sorts the table.
- **Honest under failure.** Each source has a 2 s timeout and fails alone. A dead source shows "unavailable", never 0: an empty outbox and an unreachable monitor must not look the same.
- **Money is never a float.** Cents arrive as strings and are formatted with BigInt (decision 0001).
- **Security headers:**
  - **CSP:** a per-request nonce (`proxy.ts`, from the Next.js 16 CSP guide). No inline styles or scripts, `frame-ancestors 'none'`, `connect-src 'self'`.
  - **Other headers:** `X-Powered-By` removed; `nosniff`, `no-referrer` and `Cache-Control: no-store` on every response.
  - **Telemetry:** Next.js's anonymous telemetry is disabled in the image.
  - **Checked end to end:** `dashboard-check.sh` checks every header, that every script carries the nonce, and that no internal address reaches the browser.
- **Refresh:** `router.refresh()` every 5 s, paused while the tab is hidden.
- **What it doesn't do:** no login. It's bound to 127.0.0.1 like the other UIs; anywhere else it would need authentication before anything else.

## References

- Prometheus naming and labels: https://prometheus.io/docs/practices/naming/
- Histograms and quantiles: https://prometheus.io/docs/practices/histograms/
- Alerting rules: https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/
- RED method (Tom Wilkie): https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/
- USE method (Brendan Gregg): https://www.brendangregg.com/usemethod.html
- Google SRE book, "Monitoring Distributed Systems": https://sre.google/sre-book/monitoring-distributed-systems/
- Grafana provisioning: https://grafana.com/docs/grafana/latest/administration/provisioning/
- W3C Trace Context: https://www.w3.org/TR/trace-context/
- OpenTelemetry messaging spans (producer/consumer, links for batches): https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/
- OpenTelemetry sampling: https://opentelemetry.io/docs/concepts/sampling/
- Next.js 16 docs, bundled in `dashboard/node_modules/next/dist/docs` (self-hosting, `output: 'standalone'`, Content Security Policy, `useRouter().refresh()`)
- Backend for frontend pattern: https://samnewman.io/patterns/architectural/bff/
- Grafana dashboard best practices: https://grafana.com/docs/grafana/latest/dashboards/build-dashboards/best-practices/
