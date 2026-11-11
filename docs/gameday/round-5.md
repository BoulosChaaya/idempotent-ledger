# Round 5: a forgotten transaction holds a lock

**What breaks:** someone opens a `psql` session, starts a transaction, locks one of the accounts the load uses (`SELECT … FOR UPDATE`), and walks away without committing. This is a console left open, a migration script paused at a prompt, or a job that crashed between `BEGIN` and `COMMIT` with its connection still open.
**Heals by itself?** No. Postgres never ends a transaction on its own here, so the lock is held until that session ends.
**Where this comes from:** no chaos scenario covered it. This is the first time the system meets it.

**This round is different from the others.** Every service stays up, and the system's own alerting sees very little of it. Hold it for at least 2 minutes before fixing, and pay attention to what each tab does *not* tell you.

**What changed since game 2:** in game 2, a transfer waiting on the lock held its connection for the full 5 s `statement_timeout`, and **no alert fired at all**. The API now has a 1 s `lock_timeout` (fix 9, `src/db/session-timeouts.ts`), so the same wait now ends after 1 s. This page describes the round with that fix, from CI. The [game 2 incident report](../incidents/GD2-R5-forgotten-lock.md) records how it looked before.

---

## 1. Green

```bash
./scripts/gameday/gameday.sh status
```
**Expected:** seven `ok` lines, then `GREEN`.

## 2. Break

```bash
./scripts/gameday/gameday.sh break 5
```
**Expected:** `round 5: broken`, and `Go look: docs/gameday/round-5.md, step 3`. Note the time.

## 3. Look

Here is what happens, then what each tab shows (CI numbers).

**What's happening underneath:** a transfer that touches the locked account waits for the lock. After **1 s** the API's `lock_timeout` cancels the wait, and it answers `503` (retryable: nothing written). The client retries with the same key, waits on the lock again, and gets another `503`. So each client stays stuck on the one transfer it's trying to make, and within seconds all four are stuck on the locked account. **Writes still nearly stop:** in CI the load completed **83 transfers in 2 minutes**, against about 2,400 normally. The lock timeout makes the stall fail fast and visibly. It doesn't remove the stall: only ending the forgotten session does.

| Where | What you'll see (CI) |
|---|---|
| Grafana → API → **Transfers by outcome** | `created` falls to 0, and a **`retryable`** line appears at about 1.7/s. |
| Grafana → API → **HTTP errors and client hang-ups by route** | 5xx on `/transfers` at about 1.7/s. |
| Grafana → API → **POST /transfers latency** | p50 about 1.7 s, p99 about 2.5 s: requests are waiting for the lock timeout. |
| Grafana → API → **DB pool** | `total` up to about 6, and none waiting for a connection. Connections are freed every second instead of held for 5. |
| **Alerts tab** | **WritesBlockedByOpenTransaction** (critical) Firing at 26–29 s (two CI runs). Its labels name the holder: `application_name="psql"`, `state="idle in transaction"`. Then **TransfersRetryable** at about 70 s (65–72 s in four CI runs). |
| Grafana → Explore, or http://127.0.0.1:9090/query | `ledger_db_oldest_transaction_seconds` climbs 1 s per second, labelled `psql` / `idle in transaction`. `ledger_db_lock_waiters` is above 0 whenever a transfer is waiting for the row, which is most of the time. |
| **Operator page** | **Firing alerts `1`**, then `2`. Everything else green: lags `0`, Partitions owned `12 / 12`. Write → projected p95 says `idle`: nothing is being written. |
| Terminal: `gameday.sh status` | **`NO   longest open transaction: …s`**, growing by 1 s every second. On the load line, `sent` barely moves while `retries {"503":…}` climbs. |

**Two alerts, two different questions:**
- **WritesBlockedByOpenTransaction answers *why*.** Sessions are waiting on a lock, and the oldest open transaction is a `psql` session idle in its transaction. It fires at 26–29 s: the transaction is open more than 10 s, a lock waiter is seen, and that has held for 10 s.
- **TransfersRetryable answers *what*.** The API is turning transfers away. It fires about 45 s later, because it averages over a minute.

Neither gives the pid you need for the fix. That's what step 4 is for.

Before fix 7, only the open-transaction line in `status` named the cause.

## 4. Dig

This round is dug out of Postgres, from its own view of every session. Run each command, then read the output.

**Who is connected, and what are they doing?**
```bash
docker compose exec postgres psql -U postgres -d ledger -c "SELECT pid, application_name, state, wait_event_type, date_trunc('second', now() - xact_start) AS open_for, left(query, 60) AS query FROM pg_stat_activity WHERE datname = 'ledger' AND state <> 'idle' ORDER BY xact_start"
```
**Expected:**
- At the top, the oldest: one session with `application_name` **`psql`** and state **`idle in transaction`**, open for minutes. Its query is `SELECT id FROM accounts WHERE id = … FOR UPDATE;`. **Note its `pid`.**
- Below it, a few `ledger-api` sessions in state `active` with `wait_event_type` **`Lock`**: transfers waiting for that row, each for at most 1 s. In CI there were **2 to 3** of them at the moment of the snapshot (8 to 9 before the lock timeout).

"Idle in transaction" means the session did something inside a transaction and has done nothing since: it's holding its locks and waiting for a `COMMIT` that never comes.

**Who blocks whom?**
```bash
docker compose exec postgres psql -U postgres -d ledger -c "SELECT pid, pg_blocking_pids(pid) AS blocked_by, left(query, 50) AS query FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0"
```
**Expected:** every row's `blocked_by` contains the `psql` session's pid, either directly or through another waiting transfer. One session is at the root of it all.

**What Postgres logged:**
```bash
docker compose logs --since "$(./scripts/gameday/gameday.sh since)" postgres | grep -c 'lock timeout'
```
**Expected:** a count that grows each time you run it. Each one is a line `ERROR:  canceling statement due to lock timeout`: a transfer that waited 1 s for the row and gave up. Before the fix, these were `statement timeout` lines after 5 s.

**One request's view (Jaeger tab).** Search:
- **Service:** `ledger-api`
- **Tags:** `error=true`
- **Lookback:** Last 15 Minutes
- Find Traces.

**Expected:** traces with red spans (41 in CI). Open one. `pg.query:SELECT ledger` (the `FOR UPDATE`) runs for about 1 s and ends in **`canceling statement due to lock timeout`**. Above it, `ledger.transfer` and `POST /transfers` are red too: the 503 the client got.

## 5. Fix

End the forgotten session. Put the `pid` you noted in step 4 in place of `<pid>`:
```bash
docker compose exec postgres psql -U postgres -d ledger -c "SELECT pg_terminate_backend(<pid>)"
```
**Expected:** one row, `t`. Postgres ends that session and rolls back its transaction, which releases the lock.

**Expected right after:**
- The waiting transfers get the row, and the clients' retries go through. Every one of them gets `201`, each applied once: the same key that kept being retried is what makes this safe.
- On `status`, `sent` moves again. `retries` stops climbing, and stays as a record of what happened.
- The open-transaction line returns to `ok`.

`pg_terminate_backend` ends one session and nothing else. It's the standard way to clear a stuck session, but in a real system, find out whose it is first: that session may be someone's half-finished work.

## 6. Green again

```bash
./scripts/gameday/gameday.sh wait-green
```
**Expected:** `GREEN` (33 s after the fix in CI). WritesBlockedByOpenTransaction resolves within 3–8 s of the fix, and TransfersRetryable 26–28 s after it (two CI runs). The load's final line still shows only `201`s.

## 7. Note

```bash
./scripts/gameday/gameday.sh note "R5 first signal: ..."
./scripts/gameday/gameday.sh note "R5 next time: ..."
```

**The question to answer in your notes:** WritesBlockedByOpenTransaction told you *who* (a `psql` session) about 45 s before TransfersRetryable told you *what*. Which one would you want to page you, and which one would you send to a dashboard only?
