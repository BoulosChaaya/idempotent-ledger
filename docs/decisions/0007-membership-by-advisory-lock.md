# 0007 — Relay membership is a lock, not a heartbeat

- **Choice:** each relay holds `pg_advisory_lock(MEMBER_NS, <own backend pid>)` on its session; live relays = count of those locks in `pg_locks`.
- **Alternative:** heartbeats in `relay_members`, with "live" meaning seen in the last 10 s (the Phase 3 design).
- **Why:** a heartbeat only notices a dead relay after its timeout. For those 10 s the survivors still compute the old fair share and leave the dead relay's partitions unowned, so those accounts' events stall. A session lock disappears the moment Postgres ends the session: on a kill immediately, on a freeze after `idle_session_timeout`, on a network loss after TCP keepalive. It is the same signal that frees the partition locks, so membership and ownership can never disagree. `relay_members` stays as an informational last-seen table.

Found while implementing Phase 3b, Nov 7, 2026.

Reference: https://www.postgresql.org/docs/17/view-pg-locks.html
