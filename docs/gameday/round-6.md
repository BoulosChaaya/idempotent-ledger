# Round 6: the monitor stops

**What breaks:** the monitor, the service that reads Postgres and Kafka and turns them into the pipeline's metrics, is stopped. Nothing in the ledger depends on it. Transfers, relays and the projector carry on exactly as before. What stops is your view of them.
**Heals by itself?** No.
**Where this comes from:** no chaos scenario covered it. Chaos scenarios check the system. This round checks what's watching the system.

**Hold it for at least 2 minutes before fixing.**

---

## 1. Green

```bash
./scripts/gameday/gameday.sh status
```
**Expected:** seven `ok` lines, then `GREEN`.

## 2. Break

```bash
./scripts/gameday/gameday.sh break 6
```
**Expected:** `round 6: broken`, and `Go look: docs/gameday/round-6.md, step 3`. Note the time.

## 3. Look

| When | Where | What you'll see |
|---|---|---|
| ~5 s | **Operator page** | Ledger sum, Outbox unsent, Oldest unsent, Partitions owned, Kafka lag and Projection lag all say **`no data`**. Write → projected p95 still shows a number (43 ms in CI), because it comes from the projector, which is still running. The Balances table still works: it reads the API, not the monitor. |
| ~5 s | Grafana → **Correctness** and **Pipeline** rows | The monitor's panels go empty: Ledger sum, Max owners, New balance mismatches, Partitions owned, Relays live, Outbox, Oldest unsent, Projection lag, Kafka lag. **Monitor sources** goes empty too: the panel that reports the monitor's health is itself drawn from the monitor. |
| ~5 s | Grafana → **API** and **Relays and projector** rows | Unchanged. Transfers are created, relays publish, and the projector applies, all at normal rates. |
| 15–30 s | Alerts tab | **TargetDown** for `monitor:9464` turns **Firing** (17–25 s in three CI runs). |
| ~35 s | Alerts tab | **CorrectnessChecksBlind** (critical) turns **Firing** (34 s in CI): the I1 series has been missing for 30 s, so the correctness alerts can't see anything. |

**The important part is what can no longer fire.** These alerts are all written against the monitor's metrics, so CorrectnessChecksBlind is there to say so out loud (fix 10):
- the whole correctness group: LedgerSumNotZero, PartitionOwnedTwice and ProjectionBalanceMismatch
- PartitionsUnowned, OutboxStalled and ProjectionLagging
- MonitorSourceDown

With the monitor stopped, those series don't exist, and a rule over a missing series is simply false. In CI, Prometheus held **0** `monitor_source_up` series during the round. If money stopped adding up now, nothing would say so.

## 4. Dig

**Stopped or crashed?**
```bash
docker compose ps -a monitor
```
**Expected:** `Exited (0)`.

**What Prometheus still has.** Open http://127.0.0.1:9090/query and run:
```
count by (job) ({__name__=~"ledger_.*"})
```
**Expected:** only `api`, from the API's own transfer counter (2 series in CI). Every other `ledger_*` metric came from the monitor and is gone. Run it again after the fix to see `monitor` come back.

**Is the system itself fine?** Ask the database directly, the way the audit does:
```bash
docker compose exec postgres psql -U postgres -d ledger -tAc "SELECT SUM(amount) FROM entries"
```
**Expected:** `0`. The ledger is fine. It's only the view of it that's gone.

## 5. Fix

```bash
docker compose start monitor
```
**Expected:**
- The operator page's tiles come back within a refresh or two. CorrectnessChecksBlind resolves within about 7 s, and TargetDown within about 8 s.
- The monitor's Kafka reader starts too. Watch **Monitor sources** in case it restarts, the startup crash from game 1. If it does, the bulkhead handles it.

## 6. Green again

```bash
./scripts/gameday/gameday.sh wait-green
```
**Expected:** `GREEN` (34 s after the fix in CI).

## 7. Note

```bash
./scripts/gameday/gameday.sh note "R6 first signal: ..."
./scripts/gameday/gameday.sh note "R6 next time: ..."
```

**The question to answer in your notes:** before fix 10, a `warning` TargetDown was the only alert while the correctness checks were blind. Now CorrectnessChecksBlind says it at `critical` after about 35 s. Is 35 s blind acceptable for a ledger, and what would you check first when it fires?

---

That was the last round. Go to [After the game](README.md#after-the-game) and run `end`.
