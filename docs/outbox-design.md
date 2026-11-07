# Outbox and Relays — Design (Phase 3)

Status: draft for review. It resolves design.md §6 with option (b): relays own partitions.

This is how ledger events leave Postgres and reach the consumer: at least once, and in order per account, even with several relays, crashes, a Redpanda restart, or a relay that is cut off without knowing it.

## 1. The picture

```
 POST /transfers                       Postgres                                  Redpanda           Consumer
 ┌──────────┐  one transaction  ┌────────────────────────┐   relay-1 owns p0–p3   ┌──────────────┐   ┌───────────────┐
 │   api    │ ────────────────▶ │ entries  (account_seq) │ ─▶ relay-2 owns p4–p7 ─▶│ ledger.entries│ ─▶│ projector     │
 └──────────┘  + outbox rows    │ outbox   (partition)   │   relay-3 owns p8–p11  │ key=account_id│   │ applies in    │
               + NOTIFY         │ relay_members          │   (advisory locks)     └──────────────┘   │ account_seq   │
                                └────────────────────────┘                                          │ order, once   │
                                                                                                    └───────────────┘
```

## 2. Events: one per entry, keyed by account

A transfer writes two entries, so it writes **two outbox rows**: one for the debited account and one for the credited account. Each event belongs to exactly one account. That is what lets "partition key = account ID" mean something.

```json
{
  "event_id": "uuid",
  "event_type": "entry.posted",
  "transfer_id": "uuid",
  "account_id": "42",
  "account_seq": "17",
  "amount": "-500",
  "balance_after": "1200",
  "created_at": "2026-11-07T15:00:00.000Z"
}
```

`account_seq` is the heart of the ordering guarantee. Each account has a counter that the transfer transaction increments under the account's row lock, which the transaction already holds (step 2). So for every account, entries are numbered 1, 2, 3 … with no gaps and no duplicates, enforced by `UNIQUE (account_id, account_seq)` on `entries`.

## 3. Partitions and ownership

- **12 outbox partitions.** `outbox.partition` is a generated column, `hash(account_id) mod 12`, computed by Postgres. The app can't get it wrong.
- **Ownership = a Postgres advisory lock.** A relay owns partition *p* while its session holds `pg_try_advisory_lock(<namespace>, p)`. Advisory locks are exclusive: two sessions can't hold the same one. They are also tied to the session, so when a relay's connection dies, Postgres releases its partitions automatically.
- **Membership** (changed in Phase 3b, decision 0007). Each relay holds a membership advisory lock keyed by its own backend pid. Live relays are counted from `pg_locks`, so a relay that dies or freezes drops out the instant Postgres ends its session; there's no heartbeat timeout to wait for. Each relay's fair share is `ceil(12 / live)`. `relay_members` remains, but only as an informational "who is up, last seen" table.
- **Rebalancing, every 1 s per relay:**
  - Above the fair share: release the highest-numbered partitions, but only between batches, never mid-batch.
  - Below the fair share: try to take free partitions.

  This converges without a coordinator. The advisory lock decides every race.

Why not `FOR UPDATE SKIP LOCKED` across all relays, which is what the plan first said? Several relays skipping each other's locked rows publish one account's events in arbitrary order. Ownership keeps a single publisher per partition, and SKIP LOCKED becomes unnecessary.

## 4. The relay loop (per owned partition)

```
1. read    SELECT id, event_id, payload FROM outbox
           WHERE partition = $p AND sent_at IS NULL ORDER BY id LIMIT 100
           (no transaction held open while Kafka is called)
2. publish each row to ledger.entries with key = account_id, in id order
           producer: idempotent, acks=all; stop at the first failure
3. mark    UPDATE outbox SET sent_at = now() WHERE id = ANY($acked_prefix)
           on the SAME session that holds the advisory lock
```

- Only the **contiguous acked prefix** is marked. If row 5 of 10 fails, rows 5–10 stay unsent and go out again, in order, next round.
- **Fencing comes free from the session.** Steps 1 and 3 run on the connection that holds the lock. If that connection is gone, the lock is gone too, and step 3 can't run. A relay that lost ownership can't mark rows as sent.
- **Wake-up.** The transfer transaction runs `NOTIFY outbox`, which Postgres delivers only on commit, so relays wake within milliseconds. A 1 s poll catches anything missed (F10).

## 5. The consumer (projector)

The consumer maintains a projection: per-account balance and `last_seq`, in its own tables and with its own DB role. For each event, in one transaction:

| Event's `account_seq` vs `last_seq` | Action |
|---|---|
| `= last_seq + 1` | apply it, then set `last_seq` |
| `≤ last_seq` | duplicate: skip it, count it |
| `> last_seq + 1` | early: skip it, count it (§6 explains why it comes again) |

The Kafka offset is committed only **after** that transaction commits. A crash in between causes a redelivery, and the seq check skips it (F11).

## 6. Why ordering survives a split-brain relay (F14)

The dangerous case: relay A's connection drops, but A's process is still running with publishes in flight. Relay B takes over the partition and republishes from the first unsent row. In the log, B's events can interleave with A's late ones:

```
A: e1 e2 ─ ─ ─ ─ ─ ─ e3(late)
B:          e1 e2 ─ ─ ─ ─ ─ ─ e3
log:  e1 e2 e1 e2 e3(late) e3          ← every copy in order, or a duplicate
      or  e1 e3(late) e2 e3            ← e3 arrives early
```

The consumer applies in `account_seq` order, so an early e3 is skipped, and e3 arrives again after e2, from B. **Why it always comes again:** a row is only marked sent after its own ack, by its owner, in prefix order. So if e3 is early, a lower-numbered event is still unsent, and the owner will publish everything from it onward, e3 included.

**Considered and rejected: Kafka transactions** (a `transactional.id` per partition, so a new owner fences the old producer inside Kafka). It is correct, but it needs one transactional producer per owned partition and `read_committed` consumers. It also guards only the relay hop, while `account_seq` guards ordering end to end, whatever reorders events.

**A subtlety worth knowing for interviews:** outbox `id`s come from a sequence assigned at insert time, not at commit time, so `id` order isn't commit order. For one account this can't bite. The second transaction waits on the account row lock until the first commits, and only then inserts. Across different accounts, order doesn't matter. `account_seq` makes this explicit instead of accidental.

## 7. New and updated failure rows (added to design.md §5)

| ID | Failure | Handler | Chaos injection |
|---|---|---|---|
| F13 | A relay dies | Its session ends and Postgres frees its partition and membership locks; the others see one fewer live relay and take its partitions on their next 1 s rebalance | `docker compose kill relay-2` under load |
| F14 | A relay is cut off but keeps publishing (split brain) | Fencing: it can't mark sent without its session. The consumer applies only `last_seq + 1` | A relay test hook drops its DB connection mid-batch while publishes continue |
| F15 | A relay joins or rejoins | Fair-share rebalance; every partition has exactly one owner at all times | Start with 1 relay, scale to 3, kill one, restart it; check `pg_locks` each second |
| F16 | A relay freezes with its connection open | Postgres `idle_session_timeout = 15s` on the relay role. A healthy relay queries at least every 1 s, so only a frozen one is cut off, and its locks free up | `docker compose pause relay-2` for 30 s, then unpause |
| F7–F11 | (unchanged) | Plus: only the acked prefix is marked; the consumer uses the seq check rather than event ID alone | as before |

Detection bounds (laptop numbers, measured in the chaos PRs):
- Process kill frees locks immediately.
- A freeze frees them after about 15 s.
- A network loss is bounded by TCP keepalives on the Postgres server (idle 5 s, interval 2 s, count 3), about 11 s.

## 8. Audits added

- **A5 (now stronger):** after the run drains, every entry has exactly one applied event in the projection, and per account `last_seq = MAX(entries.account_seq)`.
- **A7:** for every account, projected balance = ledger balance.
- **A8:** at every sampled second during the run, each partition 0–11 has at most one advisory-lock holder (from `pg_locks`).

## 9. Schema and roles (migration in the Phase 3 PR)

- `accounts.entry_seq BIGINT NOT NULL DEFAULT 0`; `entries.account_seq BIGINT NOT NULL`; `UNIQUE (account_id, account_seq)`
- `outbox.partition SMALLINT GENERATED ALWAYS AS (...) STORED`, plus an index on unsent rows by `(partition, id)`
- `relay_members (relay_id TEXT PK, heartbeat_at TIMESTAMPTZ)`: informational since Phase 3b; membership is the lock (decision 0007)
- Role `ledger_relay`: SELECT on `outbox`, UPDATE of `sent_at` only, read/write on `relay_members`, `idle_session_timeout = 15s`
- Role `ledger_projector`: read/write on its own projection tables only, with **no access** to ledger tables

  The projector learns everything from events, so it can't cheat by reading the ledger. That separation is what makes audit A7 meaningful.

## 10. Laptop budget

3 relays plus 1 projector at about 120–150 MB each, plus Postgres, Redpanda and the API: about 2.5 GB, well inside 8 GB.
