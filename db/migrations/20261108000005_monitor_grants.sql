-- migrate:up
-- Phase 5: what the metrics exporter may read (decision 0011).
-- Column-level SELECT only: enough to count, age and sum, nothing more.
-- It can't read transfer rows, entry history, idempotency keys, stored
-- responses or event payloads. The role is read-only and time-boxed
-- (db/init/00-roles.sh).

-- Backlog per partition and its age.
GRANT SELECT (id, partition, created_at, sent_at) ON outbox TO ledger_monitor;
-- Invariant I1 (sum of balances = 0) and the projection lag (entries written
-- vs entries projected, joined per account). One row per account, not one per entry.
GRANT SELECT (id, balance, entry_seq) ON accounts TO ledger_monitor;
GRANT SELECT (account_id, last_seq) ON projected_accounts TO ledger_monitor;
-- Durable projector totals (applied, duplicate, early, rejected, balance_mismatch).
GRANT SELECT ON projector_counters TO ledger_monitor;

-- migrate:down

REVOKE ALL ON projector_counters FROM ledger_monitor;
REVOKE ALL ON projected_accounts FROM ledger_monitor;
REVOKE ALL ON accounts FROM ledger_monitor;
REVOKE ALL ON outbox FROM ledger_monitor;
