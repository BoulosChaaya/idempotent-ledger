-- migrate:up
-- Phase 4: the projector's own tables (outbox-design.md §5). The projector
-- learns everything from events. It has NO access to ledger tables, so the
-- projection agreeing with the ledger (audit A7) proves the event stream is
-- complete and correctly ordered, not that the projector copied the ledger.

-- Per-account projection built from entry.posted events.
CREATE TABLE projected_accounts (
  account_id  BIGINT      PRIMARY KEY,
  last_seq    BIGINT      NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  balance     BIGINT      NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every applied event, once. The primary key and the (account, seq) unique
-- constraint make double-applying impossible even if the seq check had a bug.
CREATE TABLE applied_events (
  event_id     UUID        PRIMARY KEY,
  account_id   BIGINT      NOT NULL,
  account_seq  BIGINT      NOT NULL,
  amount       BIGINT      NOT NULL,
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT applied_events_account_seq_unique UNIQUE (account_id, account_seq)
);

-- What the projector saw but didn't apply, by reason. Chaos runs read these
-- to show duplicates and early arrivals were seen and handled, not just absent.
CREATE TABLE projector_counters (
  name   TEXT   PRIMARY KEY,
  value  BIGINT NOT NULL DEFAULT 0
);
INSERT INTO projector_counters (name) VALUES ('applied'), ('duplicate'), ('early'), ('rejected'), ('balance_mismatch');

-- Messages that couldn't be parsed as an entry.posted event. Kept, with their
-- Kafka coordinates, instead of being skipped silently: in a money system a
-- malformed event is a bug to investigate, not noise.
CREATE TABLE projector_rejects (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kafka_partition  INTEGER     NOT NULL,
  kafka_offset     TEXT        NOT NULL,
  raw              TEXT        NOT NULL,
  reason           TEXT        NOT NULL,
  rejected_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON projected_accounts, projector_counters TO ledger_projector;
GRANT SELECT, INSERT ON applied_events, projector_rejects TO ledger_projector;

-- The API role may READ the projection (audits, a future dashboard). The
-- reverse is the rule that matters: the projector can't read the ledger.
GRANT SELECT ON projected_accounts, applied_events, projector_counters, projector_rejects TO ledger_app;

-- migrate:down

DROP TABLE projector_rejects;
DROP TABLE projector_counters;
DROP TABLE applied_events;
DROP TABLE projected_accounts;
