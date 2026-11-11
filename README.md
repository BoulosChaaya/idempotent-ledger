# idempotent-ledger

An internal money core. It moves money between accounts, and never loses or duplicates a cent when clients retry, services crash, or the message broker goes away. Every transfer is double-entry in PostgreSQL. Its events flow through a transactional outbox, three partitioned relays and Redpanda (Kafka API) to a projector that rebuilds every balance from events alone.

**Status:** Phases 0–5 are done: ledger, idempotency, outbox, partitioned relays, projector, chaos testing, observability, load testing, and two game days with their fixes. It runs locally in Docker Compose. All numbers are from one laptop (HP dv6, i7-2630QM, 4 cores, 8 GB) under synthetic load.

## Results

| What | Result | Evidence |
|---|---|---|
| Chaos: 16 failure modes the design claims to survive | all 16 pass their audits | [docs/chaos/](docs/chaos) |
| Proof: 50 retrying clients, a Redpanda restart and a relay kill, 3 runs in a row | 3 / 3 passed. 74,128 transfers, every one applied exactly once, 0 replay mismatches | [docs/chaos/PROOF.md](docs/chaos/PROOF.md) |
| Load, open model (k6) | about **285 transfers/s** ceiling. About **200/s usable** with p99 under 60 ms | [docs/perf/results.md](docs/perf/results.md) |
| Game days: 6 faults handled by a person through the dashboards, alerts, logs and traces | 100,786 transfers across 2 games, all audits passed. **13 gaps found, all fixed** | [docs/incidents/](docs/incidents/README.md) |

The audits behind every row check, against the database itself:
- money is conserved (A1)
- no transfer is applied twice (A3)
- every event reaches the projection exactly once (A5, A7)
- no deadlocks (A6)
- one owner per outbox partition (A8)

## How it works

```mermaid
flowchart LR
  C[Client<br/>Idempotency-Key] -->|POST /transfers| API[API<br/>NestJS + Fastify]
  API -->|one transaction:<br/>entries, balances,<br/>idempotency record,<br/>outbox rows| PG[(PostgreSQL 17)]
  PG -->|12 outbox partitions,<br/>each owned by one relay<br/>advisory lock + fencing| R1[relay-1]
  PG --> R2[relay-2]
  PG --> R3[relay-3]
  R1 & R2 & R3 -->|idempotent producer| K[(Redpanda<br/>ledger.entries, 12 partitions)]
  K -->|batches, commit after DB| P[projector]
  P -->|per-account sequence:<br/>duplicates dropped| PG
  M[monitor<br/>read-only] -.-> PG
  M -.->|Kafka lag, in a<br/>child process| K
  PR[Prometheus] -.->|scrape| API & R1 & P & M
  G[Grafana] -.-> PR
  D[Operator page<br/>Next.js] -.-> API & PR
  J[Jaeger] -.-|traces through<br/>the outbox| API & R1 & P
```

| Problem | How it's solved | Decision |
|---|---|---|
| Rounding errors | Money is integer cents (`BIGINT`), never floating point | [0001](docs/decisions/0001-money-as-bigint-minor-units.md) |
| Deadlocks between two transfers | Both accounts are locked in ascending id order | [0004](docs/decisions/0004-sorted-lock-order.md) |
| A client retries a transfer | The idempotency key, a payload fingerprint and the response are stored in the same transaction. Same key + same body replays the stored answer. Same key + different body is 422 | [0005](docs/decisions/0005-idempotency-keys.md) |
| Committed in the database but never sent to Kafka | Transactional outbox: the events commit with the transfer | [outbox design](docs/outbox-design.md) |
| Several relays and event order | 12 partitions, each owned by one relay through a Postgres advisory lock. Fencing on every mark. A relay that dies or freezes loses its partitions to the others | [0006](docs/decisions/0006-partitioned-relays-and-account-seq.md), [0007](docs/decisions/0007-membership-by-advisory-lock.md) |
| At-least-once delivery | The projector applies each account's events strictly in sequence and drops duplicates | [0008](docs/decisions/0008-projector.md), [0009](docs/decisions/0009-projector-batches.md) |
| A request stuck behind a lock | `lock_timeout` 1 s and `statement_timeout` 5 s on every API connection. Both answer 503 retryable, with nothing written | [session-timeouts.ts](src/db/session-timeouts.ts) |
| Seeing all of it | Metrics per process, a read-only monitor for the invariants, alerts that name their likely causes, traces through the outbox, an operator page | [observability design](docs/observability-design.md), [0010](docs/decisions/0010-metrics-client.md)–[0016](docs/decisions/0016-alert-causes.md) |

The full failure design is in [docs/design.md](docs/design.md). Diagrams of the whole system (architecture, one transfer's workflow and sequence, data flow, event lifecycle) are in [docs/architecture/](docs/architecture/README.md).

## Run it

Docker Compose only. Needs Docker, Docker Compose, `openssl` and `curl`.

```bash
./scripts/setup-env.sh                                  # .env with random passwords
docker compose --profile test --profile chaos build
./scripts/gameday/gameday.sh up                         # the whole system, watched, with steady traffic
```

Then open the operator page at http://127.0.0.1:3002, Grafana at http://127.0.0.1:3001 (user `admin`, password in `.env`), alerts at http://127.0.0.1:9090/alerts, and traces at http://127.0.0.1:16686. `./scripts/gameday/gameday.sh end` stops the traffic and audits everything.

### Reproduce the numbers

Each line starts from a fresh stack (`docker compose down -v` first: it deletes data) and ends with the same audit.

| Number | Command | Takes |
|---|---|---|
| The chaos proof, 3 runs | `./scripts/chaos/PROOF.sh` | ~7 min |
| One failure mode, e.g. a relay dying | `./scripts/chaos/F13-relay-dies.sh` (add `OBSERVE=1` to watch it) | 2–3 min each |
| Latency per arrival rate | `./scripts/perf/run.sh` | ~10 min |
| A game day | `./scripts/gameday/gameday.sh up`, then the guide in [docs/gameday/](docs/gameday/README.md) | ~1 h per game |
| The game day, unattended | `./scripts/gameday/smoke.sh` | ~15 min |
| Integration tests | `docker compose up -d --wait redpanda api && docker compose run --rm test` | ~1 min |

## Operate it

[docs/runbook.md](docs/runbook.md) covers starting and stopping, where to look, what every alert means and what to do about it, and secrets. Every response in it was exercised in a chaos scenario or a game day.

## API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/accounts` | `{"kind":"customer"\|"system"}` → 201 |
| `GET` | `/accounts/:id` | balance as a string of cents |
| `GET` | `/accounts?limit=` | newest accounts (1–100, default 20), ledger balance beside the projection's |
| `POST` | `/transfers` | header `Idempotency-Key`, body `{"from_account_id","to_account_id","amount"}` (integer cents) → 201. A retry with the same key and body replays the original status and body with `Idempotent-Replayed: true` |
| `GET` | `/transfers?limit=` | newest transfers (1–100, default 20) |

Errors are `{"error": "<code>", "message": "..."}`:
- 400 `validation_failed` (not stored)
- 404 `account_not_found`, 409 `insufficient_funds` (stored against the key and replayed on retry)
- 422 `idempotency_key_reused`: same key, different body
- 503 `retryable` with `Retry-After`: nothing was written, so retry with the same key

## Repository map

| Path | What |
|---|---|
| `src/ledger`, `src/db` | API, transfers, idempotency, transactions and timeouts |
| `src/relay`, `src/projector` | outbox relays, Kafka consumer |
| `src/monitor`, `src/metrics`, `src/telemetry`, `src/kafka` | invariants exporter, metrics, tracing, Kafka client logging |
| `dashboard/` | the operator page (Next.js, read-only) |
| `db/` | role setup and SQL migrations (dbmate) |
| `observability/` | Prometheus rules, Grafana dashboard, Jaeger config, all in git |
| `scripts/chaos`, `scripts/perf`, `scripts/gameday` | chaos scenarios with audits, k6 load tests, game day |
| `docs/` | design, decisions, architecture diagrams, chaos results, load results, game day guide, incident reports, runbook |

## Stack

NestJS 12 (Fastify adapter) · PostgreSQL 17 with raw SQL via `pg` · dbmate · Redpanda (Kafka API) via `@confluentinc/kafka-javascript` · Prometheus · Grafana · OpenTelemetry · Jaeger · Next.js 16 · k6 · Vitest · Docker Compose · GitHub Actions

## Limits

- **Local only:** one machine, with no failover for Postgres or Redpanda.
- **No backups are set up.**
- **Synthetic load:** no real users or traffic.
- **Nothing pages anyone:** alerts show on the Alerts page and the operator page.
- **One maintainer:** there was no human code reviewer and no on-call rotation, and no security review has been done. All of those would be needed before this held real money.
