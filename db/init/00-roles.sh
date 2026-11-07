#!/usr/bin/env bash
# Runs once, as the Postgres superuser, the first time the data volume is created
# (docker-entrypoint-initdb.d). Creates the least-privilege roles and the ledger
# database. The superuser is never used by the app, relays, projector or migrations.
#
# Roles are created here, not in migrations, because creating roles and setting
# role-level parameters needs superuser (or CREATEROLE), and the migrator is
# deliberately neither. Adding a role later means recreating the volume:
#   docker compose down -v
set -euo pipefail

: "${LEDGER_MIGRATOR_PASSWORD:?must be set}"
: "${LEDGER_APP_PASSWORD:?must be set}"
: "${LEDGER_RELAY_PASSWORD:?must be set}"
: "${LEDGER_PROJECTOR_PASSWORD:?must be set}"

# Passwords go in as psql variables (:'name'), which psql quotes safely.
psql -v ON_ERROR_STOP=1 \
     -v migrator_pw="$LEDGER_MIGRATOR_PASSWORD" \
     -v app_pw="$LEDGER_APP_PASSWORD" \
     -v relay_pw="$LEDGER_RELAY_PASSWORD" \
     -v projector_pw="$LEDGER_PROJECTOR_PASSWORD" \
     --username "$POSTGRES_USER" --dbname postgres <<'SQL'
-- Owns the schema and runs migrations. Not a superuser.
CREATE ROLE ledger_migrator LOGIN PASSWORD :'migrator_pw';
-- What the API connects as.
CREATE ROLE ledger_app LOGIN PASSWORD :'app_pw';
-- Outbox relays (outbox-design.md §9). A healthy relay runs a query at least
-- every second; a frozen one goes idle and Postgres ends its session after 15 s,
-- which frees its partition locks (F16).
CREATE ROLE ledger_relay LOGIN PASSWORD :'relay_pw';
ALTER ROLE ledger_relay SET idle_session_timeout = '15s';
-- The consumer. Gets only its own projection tables (Phase 4), never ledger tables.
CREATE ROLE ledger_projector LOGIN PASSWORD :'projector_pw';

CREATE DATABASE ledger OWNER ledger_migrator;
-- By default every role may connect to every database; close that.
REVOKE CONNECT, TEMPORARY ON DATABASE ledger FROM PUBLIC;
GRANT CONNECT ON DATABASE ledger TO ledger_app, ledger_relay, ledger_projector;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname ledger <<'SQL'
-- PG15+ already blocks CREATE on public for PUBLIC; make the owner explicit
-- and give the runtime roles usage only (they can't create tables).
ALTER SCHEMA public OWNER TO ledger_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledger_app, ledger_relay, ledger_projector;
SQL
