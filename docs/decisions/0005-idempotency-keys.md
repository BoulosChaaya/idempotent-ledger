# 0005 — Idempotency: claim with ON CONFLICT, store business outcomes, replay exact bytes

- **Choice:** in the transfer's own transaction, `INSERT ... ON CONFLICT DO NOTHING` claims the key before any account lock. The outcome (201, 404 or 409) is stored with the key and replayed with `Idempotent-Replayed: true`. A different payload under the same key → 422.
- **Alternative:** check-then-insert; a Redis lock per key; storing only successes.
- **Why:** Postgres makes a second same-key insert wait on the unique index until the first commits, then reports the conflict, so no lock service is needed (F4). Check-then-insert races: a probe on Nov 7, 2026 made 3 concurrent tests fail with `23505`. Storing 404/409 means a key always gets the same answer, so a client retrying after a timeout can't end up with a different result than the one it missed. A new attempt needs a new key.

Details:
- Fingerprint = SHA-256 of the operation plus fields in sorted order. JSON key order doesn't change it.
- `response_body` is `json`, not `jsonb` (migration 0002), because JSONB reorders keys and replays should be byte-identical.
- 400 and 503 store nothing: they never reach, or never commit, the transaction.
- Keys are global and kept forever (design.md §8). Production would scope them per client and add a TTL.

Reference: https://www.postgresql.org/docs/17/sql-insert.html#SQL-ON-CONFLICT · https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/
