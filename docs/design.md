# Idempotent Ledger — Failure Design

Status: draft for review · Phase 0 gate (plan Phase 3: "one-page design with every failure case and what handles it")

This doc is the contract for the project. Every failure the ledger claims to survive is a row in the table below. Each row becomes one chaos PR (break it on the laptop, record what happened) and, where needed, one fix PR. A failure not in this table is not claimed.

## 1. What it is

An internal money core. Clients call `POST /transfers` to move money between two accounts. Each transfer is written as double-entry ledger rows and a settlement event. The event is streamed through Redpanda to a consumer.

All money is synthetic. There is no payment provider, no real customer data and no compliance scope.

## 2. Invariants (what must always be true)

| ID | Invariant | How it's checked |
|---|---|---|
| I1 | The sum of all entries is 0 | `SELECT SUM(amount) FROM entries` = 0 |
| I2 | Every transfer has exactly 2 entries, summing to 0 | Audit query A2 |
| I3 | No transfer is applied twice, however many times a client retries | Audit query A3 |
| I4 | Customer accounts never go below 0 | `CHECK (balance >= 0)` on customer accounts, plus audit query A4 |
| I5 | Entries are immutable; corrections are new entries | The app's DB role has no `UPDATE`/`DELETE` on `entries` |
| I6 | Every committed transfer is applied by the consumer exactly once (after dedupe) | Audit query A5 |
| I7 | No deadlock errors under concurrent transfers | `pg_stat_database.deadlocks` delta = 0 over a run |

## 3. Data model (sketch)

```
accounts        (id, kind: customer|system, balance BIGINT, created_at)
transfers       (id, idempotency_key UNIQUE, from_account, to_account, amount BIGINT, created_at)
entries         (id, transfer_id, account_id, amount BIGINT)      -- +amount credit, -amount debit
idempotency_keys(key PK, fingerprint, status_code, response_body, created_at)
outbox          (id, event_id UUID UNIQUE, aggregate_id, partition, payload JSONB, created_at, sent_at NULL)
relay_members   (relay_id PK, heartbeat_at)                         -- Phase 3
projection tables (consumer's own role; see outbox-design.md §5)    -- Phase 4
```

Money is `BIGINT` minor units (cents) and is never a float (see decision 0001).

`accounts.balance` is a denormalized cache of `SUM(entries.amount)` for that account. It exists so the overdraft check is one locked row read, not a sum over history. Audit query A4 proves the cache matches the entries.

## 4. Write path (one transaction)

```
BEGIN
  1. INSERT INTO idempotency_keys (key, fingerprint) ... ON CONFLICT DO NOTHING
     - conflict + same fingerprint      → return stored response, ROLLBACK
     - conflict + different fingerprint → 422, ROLLBACK
  2. SELECT ... FROM accounts WHERE id IN (a, b) ORDER BY id FOR UPDATE   -- sorted lock order
  3. check from.balance >= amount (else 409, stored as the key's response)
  4. INSERT transfer; INSERT 2 entries; UPDATE 2 balances
  5. INSERT outbox row (event_id = new UUID)
  6. UPDATE idempotency_keys SET status_code, response_body
COMMIT
```

Because steps 1–6 share one transaction, either everything about a transfer exists, or nothing does. That includes the key, the entries and the event.

## 5. Failure table

| ID | Failure | What breaks without a handler | Handler | Chaos injection | Proves |
|---|---|---|---|---|---|
| F1 | Two transfers lock the same accounts in opposite order (A→B and B→A) | Deadlock: Postgres kills one transaction (`40P01`) | Lock both accounts with `FOR UPDATE` in ascending ID order | 2 workers hammer A→B and B→A. Run once with locks unsorted (expect deadlocks), once sorted | I7 |
| F2 | Concurrent debits on one account read the same balance | Lost update, overdraft | Row lock from F1 serializes debits; `CHECK (balance >= 0)` as a backstop | 20 workers each debit more than the balance ÷ 20 | I1, I4 |
| F3 | Client's response is lost after commit; client retries the same key | Money moves twice | Stored response returned for same key + same fingerprint | Client times out before reading the response, then retries | I3 |
| F4 | Two requests with the same key arrive at the same time | Both apply | Unique index on `idempotency_keys.key`: the second insert blocks until the first commits, then sees the conflict | 10 workers fire the same key at once | I3 |
| F5 | Same key reused with a different payload | Wrong transfer silently returned or applied | SHA-256 fingerprint of the canonical payload → 422 | Retry with the same key, different amount | I3 |
| F6 | API process killed mid-transaction | Half-written transfer | Postgres rolls back the open transaction; the key was never committed, so a retry applies exactly once | `docker compose kill api` under load, then restart | I1, I2, I3 |
| F7 | Relay killed before publishing | Events never reach the consumer | Rows stay `sent_at IS NULL`; the relay picks them up on restart | `docker compose kill relay`, restart after 30 s | I6 |
| F8 | Relay publishes, then crashes before setting `sent_at` (plan checkpoint) | Same event published twice | Consumer dedupes by `event_id` (F11) | Crash hook in the relay, enabled only by an env flag in chaos runs | I6 |
| F9 | Redpanda restarts mid-run | Publishes fail | Relay retries with exponential backoff + jitter; rows stay unsent until acked (`acks=all`, idempotent producer) | `docker compose restart redpanda` under load | I6 |
| F10 | `NOTIFY` missed (relay down when it fired) | Events sit unsent until the next transfer | Polling fallback every N seconds | Stop relay, write transfers, start relay with no new writes | I6 |
| F11 | Consumer crashes after processing, before committing its offset | Event redelivered and applied twice | Apply and record `last_seq` in one transaction; skip any event with `account_seq ≤ last_seq` (outbox-design.md §5); commit the Kafka offset only after that transaction commits | `docker compose kill consumer` under load | I6 |
| F12 | 50 workers exceed the DB pool | Requests hang or fail unpredictably | Bounded `pg` pool with acquire timeout → 503 + `Retry-After`; client retries with the same key (safe because of F3) | 50 workers against a pool of 10 | I3 |
| F13–F16 | Relay dies, split-brain relay, relay joins/rejoins, relay freezes | See [outbox-design.md §7](outbox-design.md) | See outbox-design.md §7 | I6 |

## 6. Relay ordering (decided Nov 7, 2026: option b)

Relays own outbox partitions through Postgres advisory locks. Events are one per entry, keyed by account, and carry a per-account `account_seq`. The consumer applies them strictly in `account_seq` order. The full design, the split-brain argument and the rejected alternatives are in [outbox-design.md](outbox-design.md). Decision note 0006 has the summary.

## 7. Audit queries (run after every chaos run)

- **A1** `SELECT SUM(amount) FROM entries;` → 0
- **A2** transfers whose entry count ≠ 2 or entry sum ≠ 0 → no rows
- **A3** the chaos client logs every key it got a 2xx for. The count of distinct keys must equal `SELECT COUNT(*) FROM transfers`, and no key may appear twice
- **A4** accounts where `balance ≠ SUM(entries.amount)` or customer `balance < 0` → no rows
- **A5** `transfers` left-joined to `processed_events` via outbox → no transfer missing, no event processed twice (the PK makes the second impossible; the join proves the first)
- **A6** `pg_stat_database.deadlocks` before vs after → unchanged
- **A7** per account, projected balance (consumer side) = ledger balance
- **A8** during the run, every outbox partition has at most one advisory-lock holder

A5 is tightened by outbox-design.md §8: per account, the projection's `last_seq` must equal `MAX(entries.account_seq)`.

## 8. Not claimed

These are out of scope. The README will say so.

- Postgres data loss, disk failure, replicas or failover (one Postgres node)
- Network partitions, beyond the container restarts above
- Multi-currency and FX
- Idempotency key expiry: keys are kept forever here. Production would add a TTL and must decide what a retry after expiry means
- Real payment rails, PCI DSS, audit or legal: out of scope and beyond a solo project
- Throughput: all numbers are laptop numbers (HP dv6, i7-2630QM, 8 GB) from synthetic load

## 9. Security baseline

- Two DB roles. `ledger_migrator` owns the schema. `ledger_app` gets only `SELECT`/`INSERT` on `entries`, so immutability (I5) is enforced by Postgres, not by trusting the code.
- Secrets live in `.env` (git-ignored); `.env.example` holds placeholders only.
- Only the API is published, on `127.0.0.1`. Postgres and Redpanda stay on the internal Compose network.
- All SQL is parameterized (`$1, $2`); no string-built queries.
