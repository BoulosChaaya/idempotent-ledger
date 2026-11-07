# 0008 — Projector: exact-next-seq rule, offset after DB commit, retry rather than skip

- **Choice:**
  - Apply an event only if `account_seq = last_seq + 1`. Anything lower is a duplicate and anything higher is early; both are skipped and counted.
  - Commit the Kafka offset only after the DB transaction commits.
  - On a DB error, retry the same message with backoff, forever.
  - Store malformed messages in `projector_rejects` and move on.
- **Alternatives:**
  - Dedupe by `event_id` only, or accept any newer seq.
  - Auto-commit offsets.
  - Skip a message after N DB failures.
- **Why:** `event_id` dedupe stops duplicates but not reordering. "Any newer seq" loses events: a probe on Nov 7, 2026 showed it would drop e2 when a zombie relay's late e3 arrives first. Committing the offset after the DB commit means a crash can only cause a redelivery, which the seq rule ignores, never a lost event. Skipping on DB errors would silently diverge the projection, so retrying turns an outage into lag instead. A malformed event in a money system is a bug, so it's kept for inspection.

The projector role can't read ledger tables. Projection = ledger (A7) is therefore real evidence that the stream is complete and in order.

Reference: https://www.confluent.io/blog/transactions-apache-kafka/ (why offset-after-commit gives at-least-once) · docs/outbox-design.md §5–6
