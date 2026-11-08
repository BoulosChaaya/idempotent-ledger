-- migrate:up
-- Phase 5e: GET /transfers lists the newest transfers for the dashboard,
-- every 5 s while it's open. transfers.id is a random UUID, so "newest" means
-- created_at; without this index each refresh would sort the whole table.
-- The id is a tiebreak for transfers in the same transaction-start microsecond.
CREATE INDEX transfers_created_at_idx ON transfers (created_at DESC, id DESC);

-- migrate:down

DROP INDEX transfers_created_at_idx;
