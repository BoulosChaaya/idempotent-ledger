# idempotent-ledger

An internal money core: account-to-account transfers that never lose or duplicate a cent under retries, with settlement events streamed through Redpanda to a consumer.

Status: **Phase 0 (scaffold)**. The failure design is in [docs/design.md](docs/design.md), and decisions are in [docs/decisions](docs/decisions).

## Run it (Docker Compose only)

```bash
cp .env.example .env                       # then replace each password: openssl rand -hex 24
docker compose up -d --wait redpanda api   # postgres → migrate → api, plus redpanda
curl http://127.0.0.1:3000/health          # {"status":"ok","db":"ok"}
docker compose run --rm test               # integration tests against real Postgres
docker compose down                        # add -v to also delete data
```

## Stack

NestJS 12 (Fastify adapter) · PostgreSQL 17 with raw SQL via `pg` · dbmate SQL migrations · Redpanda (Kafka API) · Vitest · Docker Compose · GitHub Actions

All numbers in this repo are laptop numbers (HP dv6, i7-2630QM, 8 GB) from synthetic load.
