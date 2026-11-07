-- migrate:up

-- JSONB normalizes stored JSON: it reorders object keys and drops duplicate
-- keys. A replayed response would then differ in key order from the original.
-- JSON keeps the exact text, so a retry gets the same bytes as the first
-- response. Nothing queries inside response_body, so JSONB's indexing
-- advantages aren't needed here.
ALTER TABLE idempotency_keys ALTER COLUMN response_body TYPE JSON USING response_body::json;

-- migrate:down

ALTER TABLE idempotency_keys ALTER COLUMN response_body TYPE JSONB USING response_body::jsonb;
