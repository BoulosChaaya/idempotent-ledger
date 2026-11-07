# 0006 — Partitioned relays with advisory-lock ownership, ordered by a per-account sequence

- **Choice:** 12 outbox partitions, each owned by one relay through a session-level Postgres advisory lock, with fair-share rebalancing via a heartbeat table. Each event carries `account_seq`, and the consumer applies only `last_seq + 1`.
- **Alternatives:**
  - (a) a single active relay plus a standby: simpler, but it doesn't scale out, and it skips the rebalancing lesson.
  - SKIP LOCKED across all relays: reorders events for one account.
  - Kafka transactions for zombie fencing: correct, but heavy, and they guard only the relay hop.
- **Why:** the lock gives exclusive ownership and frees itself when a relay's session dies. Marking rows sent on that same session fences a relay that lost ownership. `account_seq` makes per-account ordering a property the consumer checks, not one the relays merely try to keep, so a split-brain relay can cause duplicates or early events but never a misapplied one.

Chosen by Boulos (option b) over the recommended (a), Nov 7, 2026. Full design: docs/outbox-design.md.

References:
- https://www.postgresql.org/docs/17/explicit-locking.html#ADVISORY-LOCKS
- https://www.postgresql.org/docs/17/runtime-config-client.html#GUC-IDLE-SESSION-TIMEOUT
- https://microservices.io/patterns/data/transactional-outbox.html
