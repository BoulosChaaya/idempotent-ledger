-- migrate:up
-- Phase 3a (outbox-design.md §2, §3, §9): per-account sequence, partitioned
-- outbox, relay membership, relay grants.

-- Per-account entry counter. The transfer increments it under the account's
-- row lock, so each account's entries are numbered 1, 2, 3 … in commit order.
ALTER TABLE accounts ADD COLUMN entry_seq BIGINT NOT NULL DEFAULT 0;

ALTER TABLE entries ADD COLUMN account_seq BIGINT;

-- Backfill any existing entries in id order, then the counters, so an existing
-- database migrates cleanly instead of only a fresh one.
UPDATE entries e
SET account_seq = numbered.seq
FROM (
  SELECT id, row_number() OVER (PARTITION BY account_id ORDER BY id) AS seq FROM entries
) numbered
WHERE numbered.id = e.id;

UPDATE accounts a
SET entry_seq = counts.n
FROM (SELECT account_id, COUNT(*) AS n FROM entries GROUP BY account_id) counts
WHERE counts.account_id = a.id;

ALTER TABLE entries ALTER COLUMN account_seq SET NOT NULL;
ALTER TABLE entries ADD CONSTRAINT entries_account_seq_positive CHECK (account_seq > 0);
-- No gaps are enforced by the counter; no duplicates by this constraint.
-- Its index also serves "entries for account X in order".
ALTER TABLE entries ADD CONSTRAINT entries_account_seq_unique UNIQUE (account_id, account_seq);

-- Outbox partition, computed by Postgres so the app can't get it wrong.
-- hashtextextended is IMMUTABLE (required for a generated column) and is the
-- same hash Postgres uses for hash partitioning. The mask keeps it
-- non-negative. The value is STORED, so it never changes for an existing row.
-- Changing the 12 later is a repartitioning migration, not a config change.
ALTER TABLE outbox
  ADD COLUMN partition SMALLINT
  GENERATED ALWAYS AS (((hashtextextended(aggregate_id, 0) & 9223372036854775807) % 12)::smallint) STORED;

-- Relays read "unsent rows of partition p, in id order". This partial index is
-- exactly that and stays small however large the outbox grows.
DROP INDEX outbox_unsent_idx;
CREATE INDEX outbox_unsent_by_partition_idx ON outbox (partition, id) WHERE sent_at IS NULL;

-- Relay membership for fair-share rebalancing (outbox-design.md §3).
CREATE TABLE relay_members (
  relay_id      TEXT        PRIMARY KEY CHECK (length(relay_id) BETWEEN 1 AND 100),
  heartbeat_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Relay privileges: read the outbox, set sent_at and nothing else, and manage
-- membership. No access to accounts, transfers, entries or keys.
GRANT SELECT ON outbox TO ledger_relay;
GRANT UPDATE (sent_at) ON outbox TO ledger_relay;
GRANT SELECT, INSERT, UPDATE, DELETE ON relay_members TO ledger_relay;

-- migrate:down

REVOKE ALL ON relay_members FROM ledger_relay;
REVOKE ALL ON outbox FROM ledger_relay;
DROP TABLE relay_members;
DROP INDEX outbox_unsent_by_partition_idx;
ALTER TABLE outbox DROP COLUMN partition;
CREATE INDEX outbox_unsent_idx ON outbox (id) WHERE sent_at IS NULL;
ALTER TABLE entries DROP CONSTRAINT entries_account_seq_unique;
ALTER TABLE entries DROP CONSTRAINT entries_account_seq_positive;
ALTER TABLE entries DROP COLUMN account_seq;
ALTER TABLE accounts DROP COLUMN entry_seq;
