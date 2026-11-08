-- migrate:up
-- Phase 5c: the outbox carries the trace context of the transaction that
-- wrote each row, so a relay can continue the same trace (decision 0013).
-- NULL when tracing is off. Only the W3C traceparent (ids and a flags byte),
-- never baggage or anything from the request body. The CHECK keeps the column
-- from becoming a place to stash arbitrary data.
ALTER TABLE outbox
  ADD COLUMN trace_parent TEXT
  CONSTRAINT outbox_trace_parent_format
  CHECK (trace_parent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');

-- No new grants: ledger_app already inserts outbox rows (table-level INSERT)
-- and ledger_relay already reads them (table-level SELECT). ledger_monitor's
-- grants are column-level and don't include this column.

-- migrate:down

ALTER TABLE outbox DROP COLUMN trace_parent;
