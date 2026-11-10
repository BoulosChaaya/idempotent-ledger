# Round 2: a relay freezes

**What breaks:** `relay-2` is paused (`docker compose pause`). The process stops running, but its database connection stays open, so its locks still look alive. This is a long garbage-collection pause, a hung process, or a VM frozen by its host. It's harder to spot than a crash: nothing exits, and nothing logs.
**Heals by itself?** **Partly.** After about 15 s, Postgres ends the frozen relay's idle session (`idle_session_timeout = 15s` on the relay role). That frees its locks, and the other two relays take its partitions within about 1 s. The frozen process stays frozen until you unpause it.
**Where this was proven:** chaos scenario F16 ([docs/chaos/F16-relay-frozen.md](../chaos/F16-relay-frozen.md)): takeover after 16 s, rejoin 2 s after unpause, audit passed.

---

## 1. Green

```bash
./scripts/gameday/gameday.sh status
```
**Expected:** seven `ok` lines, then `GREEN`.

## 2. Break

```bash
./scripts/gameday/gameday.sh break 2
```
**Expected:** `round 2: broken`, and `Go look: docs/gameday/round-2.md, step 3`. Note the time.

## 3. Look

In the order it happens. The first 15 seconds are the point of this round: watch how little looks wrong.

| When | Where | What you'll see |
|---|---|---|
| 0–15 s | Grafana → Correctness → **Relays live** and **Partitions owned** | Still `3` and `12`. relay-2's session still holds its locks, so from the database it looks alive. |
| 0–15 s | Grafana → Pipeline → **Outbox unsent rows, per partition** | Four lines (relay-2's partitions) climb steadily. The other eight stay near 0. |
| 0–15 s | Grafana → Pipeline → **Oldest unsent row age**, and the operator page's **Oldest unsent** | Climbs about 1 s per second. |
| 5–10 s | Grafana → Processes → **Scrape targets up** | `relay relay-2:9464` drops to 0. A frozen process can't answer Prometheus (scrape timeout 4 s). relay-2's line in **Events published per relay** ends. |
| 5–15 s | Alerts tab | **TargetDown** turns **Pending** for `relay-2:9464`. |
| 16–17 s | Grafana → Correctness | **Relays live** drops to `2`. Postgres has ended relay-2's session, freeing its locks. |
| 16–18 s | Grafana → Pipeline → **Partitions owned per relay** | relay-1 and relay-3 step from 4 to 6. The four climbing lines in **Outbox unsent** fall back to near 0, and **Oldest unsent row age** drops back to about 0. |
| 20–30 s | Alerts tab, operator page | **TargetDown** turns **Firing**. **Firing alerts** shows `1`. It stays firing: the process is still frozen. |

**What you won't see:** OutboxStalled. The oldest row peaks at 12–16 s (12.5 and 15.8 in two CI runs), under that alert's 30 s line. PartitionsUnowned doesn't fire either: the partitions had an owner the whole time, even if that owner was frozen.

## 4. Dig

**Is it stopped, or frozen?**
```bash
docker compose ps -a relay-2
```
**Expected:** `Up … (Paused)`. Compare this with round 1's `Exited (137)`: the container is still there, and the process inside isn't running.

**Who cut it off?** Postgres did, and it says so:
```bash
docker compose logs --since "$(./scripts/gameday/gameday.sh since)" postgres | grep 'idle-session'
```
**Expected:** one line saying `FATAL:  terminating connection due to idle-session timeout`, about 15 s after the break. That's relay-2's session.

**What did relay-2 say?**
```bash
docker compose logs --since "$(./scripts/gameday/gameday.sh since)" relay-2
```
**Expected:** nothing from the last few minutes. A frozen process doesn't log, and that silence is itself the clue.

**Who took over?**
```bash
docker compose logs --since "$(./scripts/gameday/gameday.sh since)" relay-1 relay-3 | grep '"event":"ownership"'
```
**Expected:** one line each, `"live":2,"target":6`, 16–17 s after the break.

**One transfer's view.** Every outbox row stores its transfer's trace id, so the events that waited longest lead straight to their traces:
```bash
./scripts/gameday/gameday.sh slowest
```
**Expected:** three lines like `15.8 s  http://127.0.0.1:16686/trace/4bf9…`, with waits up to about 16 s. (Normal waits are well under a second.) Open the first link in the browser. In Jaeger's timeline:
- `POST /transfers` and `ledger.transfer` (the API writing the transfer) are short, at the left.
- Then there's a long empty gap.
- Then `send ledger.entries` (a relay publishing the event) and `process ledger.entries` (the projector applying it), at the right.

The gap is the event waiting in relay-2's frozen partition until relay-1 or relay-3 took it over.

## 5. Fix

```bash
docker compose unpause relay-2
```
**Expected, within a few seconds:**
- relay-2 wakes up, and its next query hits the session Postgres closed. In its logs (`docker compose logs --since "$(./scripts/gameday/gameday.sh since)" relay-2`), three lines in this order:
  - `"event":"session_lost"` with `"owned":[…]`: it finds out only now. The `error` is either the same timeout Postgres logged (`terminating connection due to idle-session timeout`) or `Client has encountered a connection error and is not queryable`, sometimes after a `session_error` line. Which one depends on whether the closed connection is noticed by a query or by the client first. Both mean the same thing.
  - `session_open`: a new connection.
  - `ownership` with `"live":3,"target":4`.
- For 2–3 seconds while it rejoins, **Partitions owned** can read below 12 (`8` and `10` in two CI runs). relay-1 and relay-3 give back 2 each as soon as they see 3 members, a moment before relay-2 takes them. Then it's 12 again, with three lines at 4 in **Partitions owned per relay**. That's too short for PartitionsUnowned, which needs 30 s.
- **TargetDown** goes back to Inactive within a few seconds.

**Rarely**, the freeze landed between a relay sending a batch to Kafka and marking it sent in the outbox. Then the new owner sends those rows again. The projector recognises them by sequence number and counts them as `duplicate` in **Projector events by result**, rather than applying them twice. If you see a `duplicate` blip, that's the at-least-once delivery being caught, not a bug.

## 6. Green again

```bash
./scripts/gameday/gameday.sh wait-green
```
**Expected:** `GREEN`.

## 7. Note

```bash
./scripts/gameday/gameday.sh note "R2 first signal: ..."
./scripts/gameday/gameday.sh note "R2 next time: ..."
```

**The question to answer in your notes:** for the first 15 s, "Relays live" said 3 while one relay was frozen. Which signal was honest during that window? (Two candidates: the scrape failing, and the oldest unsent age climbing on exactly four partitions.)
