# idempotent-ledger

An internal money core: account-to-account transfers that never lose or duplicate a cent under retries, with settlement events streamed through Redpanda to a consumer.

Status: **Phase 5 (observability), in progress.** Phases 0–4 are done: each transfer writes one `entry.posted` event per entry to a partitioned outbox; three relays publish them to Redpanda (`ledger.entries`); a projector rebuilds every balance from events alone, applying each account strictly in sequence ([design](docs/outbox-design.md)). Phase 5 adds Prometheus metrics for every process, a monitor that watches the outbox, partition ownership, projection lag and the money invariants, a Grafana dashboard defined in git, OpenTelemetry traces that follow each transfer through the outbox and Kafka, and a read-only operator page ([design](docs/observability-design.md)). The failure design is in [docs/design.md](docs/design.md), and decisions are in [docs/decisions](docs/decisions).

## Run it (Docker Compose only)

```bash
cp .env.example .env                       # then replace each password: openssl rand -hex 24
                                           # (new roles added? recreate the DB volume: docker compose down -v)
docker compose up -d --wait redpanda api   # postgres → migrate → api, plus redpanda
curl http://127.0.0.1:3000/health          # {"status":"ok","db":"ok"}
docker compose run --rm test               # integration tests (before relays: they need the partitions free)
./scripts/e2e-pipeline.sh                  # relays + projector up, 21 transfers, projection = ledger
./scripts/metrics-check.sh                 # monitor + Prometheus up, state read back through Prometheus
./scripts/dashboard-check.sh               # operator page on 127.0.0.1:3002: real data, security headers
./scripts/trace-check.sh                   # tracing on, one transfer's trace api → relay → projector in Jaeger
                                           # Prometheus :9090 · Grafana :3001 · dashboard :3002 · Jaeger :16686 (all 127.0.0.1)
OBSERVE=1 ./scripts/chaos/F13-relay-dies.sh # any chaos scenario, watched on the dashboard
./scripts/perf/run.sh                      # k6 load test: latency per arrival rate, then the audit (docs/perf)
docker compose down                        # add -v to also delete data
```

## Chaos testing

Every failure the design claims to survive has a script in [`scripts/chaos/`](scripts/chaos/README.md): a fresh stack, 50 retrying clients, a timed fault, then audits A1–A8. Results from the laptop runs are in [`docs/chaos/`](docs/chaos). The first laptop session: [docs/runbooks/laptop-session-1.md](docs/runbooks/laptop-session-1.md).

## Stack

NestJS 12 (Fastify adapter) · PostgreSQL 17 with raw SQL via `pg` · dbmate SQL migrations · Redpanda (Kafka API) · Prometheus · Grafana · OpenTelemetry · Jaeger · Next.js 16 (dashboard) · k6 · Vitest · Docker Compose · GitHub Actions

All numbers in this repo are laptop numbers (HP dv6, i7-2630QM, 8 GB) from synthetic load.

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/accounts?limit=` | newest accounts (1–100, default 20), ledger balance beside the projection's |
| `GET` | `/transfers?limit=` | newest transfers (1–100, default 20) |
| `POST` | `/accounts` | `{"kind":"customer"\|"system"}` → 201 |
| `GET` | `/accounts/:id` | balance as a string of cents |
| `POST` | `/transfers` | header `Idempotency-Key`, body `{"from_account_id","to_account_id","amount"}` (integer cents) → 201. A retry with the same key and body replays the original status and body with `Idempotent-Replayed: true` |

Errors are `{"error": "<code>", "message": "..."}`:
- 400 `validation_failed` (not stored)
- 404 `account_not_found`, 409 `insufficient_funds` (stored against the key and replayed on retry)
- 422 `idempotency_key_reused`: same key, different body
- 503 `retryable` with `Retry-After`: nothing was written, so retry with the same key
