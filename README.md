# idempotent-ledger

An internal money core: account-to-account transfers that never lose or duplicate a cent under retries, with settlement events streamed through Redpanda to a consumer.

Status: **Phase 3a (outbox events)**: each transfer also writes one `entry.posted` event per entry to a partitioned outbox ([design](docs/outbox-design.md)). Relays come next. The failure design is in [docs/design.md](docs/design.md), and decisions are in [docs/decisions](docs/decisions).

## Run it (Docker Compose only)

```bash
cp .env.example .env                       # then replace each password: openssl rand -hex 24
                                           # (new roles added? recreate the DB volume: docker compose down -v)
docker compose up -d --wait redpanda api   # postgres → migrate → api, plus redpanda
curl http://127.0.0.1:3000/health          # {"status":"ok","db":"ok"}
docker compose run --rm test               # integration tests against real Postgres
docker compose down                        # add -v to also delete data
```

## Stack

NestJS 12 (Fastify adapter) · PostgreSQL 17 with raw SQL via `pg` · dbmate SQL migrations · Redpanda (Kafka API) · Vitest · Docker Compose · GitHub Actions

All numbers in this repo are laptop numbers (HP dv6, i7-2630QM, 8 GB) from synthetic load.

## API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/accounts` | `{"kind":"customer"\|"system"}` → 201 |
| `GET` | `/accounts/:id` | balance as a string of cents |
| `POST` | `/transfers` | header `Idempotency-Key`, body `{"from_account_id","to_account_id","amount"}` (integer cents) → 201. A retry with the same key and body replays the original status and body with `Idempotent-Replayed: true` |

Errors are `{"error": "<code>", "message": "..."}`:
- 400 `validation_failed` (not stored)
- 404 `account_not_found`, 409 `insufficient_funds` (stored against the key and replayed on retry)
- 422 `idempotency_key_reused`: same key, different body
- 503 `retryable` with `Retry-After`: nothing was written, so retry with the same key
