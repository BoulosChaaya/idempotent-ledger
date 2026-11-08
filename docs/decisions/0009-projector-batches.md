# 0009 — Projector applies Kafka batches, not single events

- **Choice:**
  - `eachBatch` with up to 200 messages: one DB transaction and one offset commit per batch, with a fixed number of SQL statements (`unnest` arrays) whatever the size.
  - 3 Kafka partitions processed concurrently.
  - Counters updated once per batch, one statement per counter in sorted name order.
- **Alternative:** one transaction and one offset commit per event (Phase 4); or batching with no partition concurrency.
- **Why:** the first laptop chaos run (F13, Nov 8, 2026) showed the projector falling behind the writers (about 615 events/s in). The audit judged it mid-catch-up: 3 checks failed, and all passed on a rerun once it caught up. That's a throughput gap in the design, not a hardware limit.
  - **Local benchmark of the DB side:** 686 events/s one at a time, 9,548 in batches of 32, 34,389 in batches of 200.
  - **Concurrency is safe:** one account's events live in one Kafka partition (key = account id), so concurrent batches never share an account.
  - **Counter-row ordering is deliberate:** two batches can't deadlock on the shared counter rows.

The rule is unchanged: apply only `account_seq = last_seq + 1`, in log order. A crash before the offset commit redelivers the whole batch, and each event in it counts as a duplicate.

Reference: `js.consumer.max.batch.size` and `partitionsConsumedConcurrently` in the client's MIGRATION.md (Confluent's kafka-javascript)
