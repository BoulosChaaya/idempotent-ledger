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
: "${LEDGER_MONITOR_PASSWORD:?must be set}"

# Passwords go in as psql variables (:'name'), which psql quotes safely.
psql -v ON_ERROR_STOP=1 \
     -v migrator_pw="$LEDGER_MIGRATOR_PASSWORD" \
     -v app_pw="$LEDGER_APP_PASSWORD" \
     -v relay_pw="$LEDGER_RELAY_PASSWORD" \
     -v projector_pw="$LEDGER_PROJECTOR_PASSWORD" \
     -v monitor_pw="$LEDGER_MONITOR_PASSWORD" \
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
-- The metrics exporter (Phase 5, decision 0011). Read-only at the role level,
-- and every statement is cut off after 2 s, so a slow scrape can never hold
-- locks or connections for long. Its table grants are column-level (migration 0005).
CREATE ROLE ledger_monitor LOGIN PASSWORD :'monitor_pw';
ALTER ROLE ledger_monitor SET default_transaction_read_only = on;
ALTER ROLE ledger_monitor SET statement_timeout = '2s';
ALTER ROLE ledger_monitor SET idle_session_timeout = '60s';
-- Owns the one function that tells the monitor about OTHER sessions' open
-- transactions and lock waits (migration 0008, decision 0011). Postgres
-- hides those columns of pg_stat_activity from ordinary roles, so the
-- function runs as this role, which can read them (pg_read_all_stats). It
-- can't log in. The migrator is a member so the migration can create the
-- function as this role; the monitor gets only EXECUTE on it, never the
-- role itself, so it sees counts and ages, not other sessions' SQL.
CREATE ROLE ledger_stats NOLOGIN;
GRANT pg_read_all_stats TO ledger_stats;
GRANT ledger_stats TO ledger_migrator;

CREATE DATABASE ledger OWNER ledger_migrator;
-- By default every role may connect to every database; close that.
REVOKE CONNECT, TEMPORARY ON DATABASE ledger FROM PUBLIC;
GRANT CONNECT ON DATABASE ledger TO ledger_app, ledger_relay, ledger_projector, ledger_monitor;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname ledger <<'SQL'
-- PG15+ already blocks CREATE on public for PUBLIC; make the owner explicit
-- and give the runtime roles usage only (they can't create tables).
ALTER SCHEMA public OWNER TO ledger_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledger_app, ledger_relay, ledger_projector, ledger_monitor;
-- So the migration can create the stats function owned by ledger_stats.
GRANT USAGE, CREATE ON SCHEMA public TO ledger_stats;
SQL
