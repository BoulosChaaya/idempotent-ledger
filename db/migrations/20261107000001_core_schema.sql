-- migrate:up

-- Accounts. balance is a cache of SUM(entries.amount) (decision 0003),
-- checked by audit query A4. Money is BIGINT cents (decision 0001).
CREATE TABLE accounts (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        TEXT        NOT NULL CHECK (kind IN ('customer', 'system')),
  balance     BIGINT      NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- I4: customer accounts never go negative. System accounts (e.g. the
  -- funding source) may, which is how money enters the ledger.
  CONSTRAINT accounts_customer_no_overdraft CHECK (kind = 'system' OR balance >= 0)
);

-- One row per transfer. UNIQUE(idempotency_key) is a second wall behind
-- idempotency_keys: even a buggy code path can't apply one key twice (I3).
CREATE TABLE transfers (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  TEXT        NOT NULL UNIQUE,
  from_account     BIGINT      NOT NULL REFERENCES accounts (id),
  to_account       BIGINT      NOT NULL REFERENCES accounts (id),
  amount           BIGINT      NOT NULL CHECK (amount > 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT transfers_distinct_accounts CHECK (from_account <> to_account)
);

-- Double-entry rows: debit negative, credit positive. Immutable (I5):
-- ledger_app gets no UPDATE/DELETE on this table below.
CREATE TABLE entries (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id  UUID        NOT NULL REFERENCES transfers (id),
  account_id   BIGINT      NOT NULL REFERENCES accounts (id),
  amount       BIGINT      NOT NULL CHECK (amount <> 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Foreign keys aren't indexed automatically in Postgres; audits and
-- per-account history need these.
CREATE INDEX entries_account_id_idx  ON entries (account_id);
CREATE INDEX entries_transfer_id_idx ON entries (transfer_id);

-- Idempotency records (design.md §4 step 1 and 6). fingerprint is the
-- SHA-256 of the canonical request payload (F5).
CREATE TABLE idempotency_keys (
  key            TEXT        PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 255),
  fingerprint    BYTEA       NOT NULL CHECK (length(fingerprint) = 32),
  status_code    INTEGER,
  response_body  JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional outbox. Rows commit with the transfer; the relay
-- (Phase 3, its own DB role) publishes them and sets sent_at.
CREATE TABLE outbox (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id      UUID        NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  aggregate_id  TEXT        NOT NULL,
  event_type    TEXT        NOT NULL,
  payload       JSONB       NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at       TIMESTAMPTZ
);
-- Partial index: the relay only ever scans unsent rows, and it stays small
-- however big the table grows.
CREATE INDEX outbox_unsent_idx ON outbox (id) WHERE sent_at IS NULL;

-- Least-privilege grants for the API (design.md §9).
GRANT SELECT, INSERT, UPDATE ON accounts         TO ledger_app;  -- balance cache
GRANT SELECT, INSERT         ON transfers        TO ledger_app;
GRANT SELECT, INSERT         ON entries          TO ledger_app;  -- no UPDATE/DELETE: I5
GRANT SELECT, INSERT, UPDATE ON idempotency_keys TO ledger_app;  -- step 6 stores the response
GRANT SELECT, INSERT         ON outbox           TO ledger_app;  -- relay marks sent, not the API

-- migrate:down

DROP TABLE outbox;
DROP TABLE idempotency_keys;
DROP TABLE entries;
DROP TABLE transfers;
DROP TABLE accounts;
