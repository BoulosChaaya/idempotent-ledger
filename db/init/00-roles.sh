#!/usr/bin/env bash
# Runs once, as the Postgres superuser, the first time the data volume is created
# (docker-entrypoint-initdb.d). Creates the two least-privilege roles and the
# ledger database. The superuser is never used by the app or migrations.
set -euo pipefail

: "${LEDGER_MIGRATOR_PASSWORD:?must be set}"
: "${LEDGER_APP_PASSWORD:?must be set}"

# Passwords go in as psql variables (:'name'), which psql quotes safely.
psql -v ON_ERROR_STOP=1 \
     -v migrator_pw="$LEDGER_MIGRATOR_PASSWORD" \
     -v app_pw="$LEDGER_APP_PASSWORD" \
     --username "$POSTGRES_USER" --dbname postgres <<'SQL'
-- Owns the schema and runs migrations. Not a superuser.
CREATE ROLE ledger_migrator LOGIN PASSWORD :'migrator_pw';
-- What the API connects as. Gets table grants from migrations, nothing else.
CREATE ROLE ledger_app LOGIN PASSWORD :'app_pw';

CREATE DATABASE ledger OWNER ledger_migrator;
-- By default every role may connect to every database; close that.
REVOKE CONNECT, TEMPORARY ON DATABASE ledger FROM PUBLIC;
GRANT CONNECT ON DATABASE ledger TO ledger_app;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname ledger <<'SQL'
-- PG15+ already blocks CREATE on public for PUBLIC; make the owner explicit
-- and give the app usage only (it can't create tables).
ALTER SCHEMA public OWNER TO ledger_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledger_app;
SQL
