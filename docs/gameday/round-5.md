# Round 5: a forgotten transaction holds a lock

**What breaks:** someone opens a `psql` session, starts a transaction, locks one of the accounts the load uses (`SELECT … FOR UPDATE`), and walks away without committing. This is a console left open, a migration script paused at a prompt, or a job that crashed between `BEGIN` and `COMMIT` with its connection still open.
**Heals by itself?** No. Postgres never ends a transaction on its own here, so the lock is held until that session ends.
**Where this comes from:** no chaos scenario covered it. This is the first time the system meets it.

**This round is different from the others.** Every service stays up, and **no alert fires**. Hold it for at least 2 minutes before fixing, and pay attention to what each tab does *not* tell you.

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

**What's happening underneath:** a transfer that touches the locked account waits for the lock. After 5 s the API's `statement_timeout` cancels it and it answers `503`. But the load's clients give up after **2 s** and retry with the same key. Each retry waits again, so each client stays stuck on the one transfer it's trying to make. Within seconds, all four clients are stuck on the locked account. In CI the load completed **69 transfers in 2 minutes**, against about 2,400 normally.

| Where | What you'll see |
|---|---|
| **Operator page** | Everything green: Ledger sum `0.00`, **Firing alerts `0`**, Partitions owned `12 / 12`, lags `0`. Write → projected p95 says `idle`, the only hint: nothing is being written. |
| **Alerts tab** | Every rule Inactive. |
| Grafana → API → **Transfers by outcome** | The `created` line falls to about 0, and **no `retryable` line appears**. |
| Grafana → API → **POST /transfers latency** and **HTTP errors by route** | Latency looks fine, and there are no 5xx errors. |
| Grafana → API → **DB pool** | `total` reaches 10, the pool's maximum. Most of those connections are waiting on Postgres. |
| Terminal: `gameday.sh status` | **`NO   longest open transaction: …s`**, growing by 1 s every second. On the load line, `sent` barely moves while `retries {"timeout":…}` climbs. |

**Why the API's metrics show nothing:** the API records each request when its response finishes sending (Fastify's `onResponse` hook). The 503s came after 5 s, to clients that had hung up at 2 s, so there was no one to send them to, and none were counted. In CI the API recorded **0** `retryable` and **0** 5xx, while Postgres cancelled **158** statements.

So the API looked healthy, the alerts were silent, and writes were close to zero. The only signals were the green check's open-transaction line, the load's retry count, and the database itself.

## 4. Dig

This round is dug out of Postgres, from its own view of every session. Run each command, then read the output.

**Who is connected, and what are they doing?**
```bash
docker compose exec postgres psql -U postgres -d ledger -c "SELECT pid, application_name, state, wait_event_type, date_trunc('second', now() - xact_start) AS open_for, left(query, 60) AS query FROM pg_stat_activity WHERE datname = 'ledger' AND state <> 'idle' ORDER BY xact_start"
```
**Expected:**
- At the top, the oldest: one session with `application_name` **`psql`** and state **`idle in transaction`**, open for minutes. Its query is `SELECT id FROM accounts WHERE id = … FOR UPDATE;`. **Note its `pid`.**
- Below it, several `ledger-api` sessions in state `active` with `wait_event_type` **`Lock`**: transfers waiting for that row. In CI there were **8** of them.

"Idle in transaction" means the session did something inside a transaction and has done nothing since: it's holding its locks and waiting for a `COMMIT` that never comes.

**Who blocks whom?**
```bash
docker compose exec postgres psql -U postgres -d ledger -c "SELECT pid, pg_blocking_pids(pid) AS blocked_by, left(query, 50) AS query FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0"
```
**Expected:** every row's `blocked_by` contains the `psql` session's pid, either directly or through another waiting transfer. One session is at the root of it all.

**What Postgres logged:**
```bash
docker compose logs --since "$(./scripts/gameday/gameday.sh since)" postgres | grep -c 'statement timeout'
```
**Expected:** a count that grows each time you run it (158 after 2 minutes in CI). Each one is a line `ERROR:  canceling statement due to statement timeout`: a transfer the API gave up on after 5 s.

**One request's view (Jaeger tab).** Search:
- **Service:** `ledger-api`
- **Tags:** `error=true`
- **Lookback:** Last 15 Minutes
- Find Traces.

**Expected:** traces with red spans (39 in CI). Open one. `pg.query:SELECT ledger` (the `FOR UPDATE`) runs for about 5 s and ends in `canceling statement due to statement timeout`. Retries of the same key show a red `pg.query:INSERT ledger` instead: they waited on the first attempt's idempotency key. Traces are where this round's error is visible from the API's side.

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
**Expected:** `GREEN` (31 s after the fix in CI). The load's final line still shows only `201`s.

## 7. Note

```bash
./scripts/gameday/gameday.sh note "R5 first signal: ..."
./scripts/gameday/gameday.sh note "R5 next time: ..."
```

**The question to answer in your notes:** if the green check didn't have its open-transaction line, what would have told you anything was wrong, and how long would it have taken?
