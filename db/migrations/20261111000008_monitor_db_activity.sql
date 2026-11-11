-- migrate:up
-- Fix 7 (docs/incidents/README.md, game day 2 round 5): a forgotten
-- transaction held a row lock for minutes and no alert fired, because
-- nothing watched open transactions or lock waits.
--
-- Postgres shows another session's xact_start, state and wait_event_type
-- only to roles with pg_read_all_stats. Rather than give the monitor that
-- role (it would also see every session's SQL text), this function runs as
-- ledger_stats (SECURITY DEFINER) and returns three numbers and two short
-- strings. search_path is pinned, so a caller can't swap in their own
-- now() or pg_stat_activity. Only the monitor may execute it.
SET ROLE ledger_stats;

CREATE FUNCTION monitor_db_activity()
RETURNS TABLE (
  oldest_xact_seconds double precision, -- age of the oldest open transaction, 0 if none
  oldest_application text,              -- its application_name, cut to 32 characters
  oldest_state text,                    -- its state, e.g. 'idle in transaction'
  lock_waiters integer                  -- sessions waiting for a lock right now
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH s AS (
    SELECT application_name, state, xact_start, wait_event_type
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND backend_type = 'client backend'
      AND pid <> pg_backend_pid()
  ), oldest AS (
    SELECT application_name, state, xact_start FROM s
    WHERE xact_start IS NOT NULL ORDER BY xact_start LIMIT 1
  )
  SELECT
    COALESCE((SELECT EXTRACT(EPOCH FROM now() - xact_start)::float8 FROM oldest), 0),
    (SELECT left(application_name, 32) FROM oldest),
    (SELECT state FROM oldest),
    (SELECT COUNT(*)::int FROM s WHERE wait_event_type = 'Lock')
$$;

REVOKE ALL ON FUNCTION monitor_db_activity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION monitor_db_activity() TO ledger_monitor;

RESET ROLE;

-- migrate:down
DROP FUNCTION monitor_db_activity();
