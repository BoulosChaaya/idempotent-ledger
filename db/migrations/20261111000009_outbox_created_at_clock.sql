-- migrate:up
-- Fix 11 (docs/incidents/README.md, game day 2 round 5). now() is the time
-- the TRANSACTION started, so a transfer that waited on a row lock got
-- outbox rows stamped before the wait, and "outbox lag" (sent_at -
-- created_at, the relay's delay) included the transaction's own lock wait:
-- the game's 5.7 s max was all lock wait, the relays took milliseconds.
-- clock_timestamp() is the moment of the INSERT itself, which in a transfer
-- comes after both account rows are locked, so outbox lag now measures
-- from the row being written to it being published. Existing rows keep
-- their values; only the default changes.
ALTER TABLE outbox ALTER COLUMN created_at SET DEFAULT clock_timestamp();

-- migrate:down
ALTER TABLE outbox ALTER COLUMN created_at SET DEFAULT now();
