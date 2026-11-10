# Round 1: a relay is killed

**What breaks:** `relay-2` is killed with SIGKILL, so it gets no chance to clean up. This is a crash, an out-of-memory kill, or a machine dying.
**Heals by itself?** The work does: the other two relays take its 4 outbox partitions within 1–2 s. The relay itself stays down until you start it.
**Where this was proven:** chaos scenario F13 ([docs/chaos/F13-relay-dies.md](../chaos/F13-relay-dies.md)), where takeover took 1–2 s and the audit passed.

---

## 1. Green

```bash
./scripts/gameday/gameday.sh status
```
**Expected:** seven `ok` lines, then `GREEN`.

## 2. Break

```bash
./scripts/gameday/gameday.sh break 1
```
**Expected:** the green check again (all `ok`), then:
```
…  round 1: broken

Round 1 is broken. Go look: docs/gameday/round-1.md, step 3.
```
Note the time it printed. Every time below is counted from it.

## 3. Look

In the order it happens:

| When | Where | What you'll see |
|---|---|---|
| 0–2 s | (not visible yet) | relay-1 and relay-3 notice relay-2's locks are gone and take its 4 partitions. Each now owns 6. |
| ~5 s | Grafana → Pipeline → **Partitions owned per relay** | The `relay-1:9464` and `relay-3:9464` lines step from 4 up to 6. The `relay-2:9464` line ends. |
| ~5 s | Grafana → Correctness → **Relays live** | `3` becomes `2`. **Partitions owned** stays `12`: no partition is left without an owner. |
| ~5 s | Grafana → Processes → **Scrape targets up** | `relay relay-2:9464` drops from 1 to 0. Prometheus can't reach it. |
| ~5 s | Grafana → Relays and projector → **Events published per relay** | relay-2's line ends. The other two rise to carry its share. |
| 5–15 s | Alerts tab | **TargetDown** turns **Pending** (yellow) with `instance="relay-2:9464"`. |
| 15–25 s | Alerts tab | **TargetDown** turns **Firing** (red). |
| 15–25 s | Operator page | **Firing alerts** shows `1`. Everything else stays green: Partitions owned `12 / 12`, Oldest unsent `0s`, balances `in sync`. |

**What you won't see:** PartitionsUnowned or OutboxStalled. No partition was ever without an owner long enough for either to trigger.

The operator page's **Partitions owned** may dip below 12 for one refresh, or not at all. The takeover is faster than the page's 5 s refresh.

## 4. Dig

**Which container, and how did it stop?**
```bash
docker compose ps -a relay-1 relay-2 relay-3
```
**Expected:** relay-1 and relay-3 `Up`. relay-2 `Exited (137)`. 137 means killed by SIGKILL (128 + 9): it didn't crash on its own, something killed it.

**Did relay-2 get to say goodbye?**
```bash
docker compose logs --tail 3 relay-2
```
**Expected:** lines from when it started at game start (events like `session_open`, `ownership`, `publisher_connected`), and **no** `"event":"shutdown"` line. A relay logs only when something changes, so nothing newer is normal. A relay stopped normally logs `shutdown` as its last line. A killed one can't.

**Who took its partitions?**
```bash
docker compose logs --since 5m relay-1 relay-3 | grep '"event":"ownership"'
```
**Expected:** one line from each of relay-1 and relay-3 with `"live":2,"target":6`, each owning 6 partitions. Together they cover 0 to 11, and no number appears in both. (There are also lines from game start with `"live":3,"target":4`.)

## 5. Fix

```bash
docker compose start relay-2
```
**Expected, within a few seconds:**
- relay-2 is back in about 5 s, and the three relays settle at 4 partitions each. In the logs, relay-1 and relay-3 each give back 2, and relay-2 takes 4: `"live":3,"target":4`.
- **Partitions owned per relay** shows three lines at 4 again.
- **TargetDown** goes back to Inactive about 10–15 s after the fix (12 s in CI).

`start`, not `up`: it restarts the same container, with tracing still on.

## 6. Green again

```bash
./scripts/gameday/gameday.sh wait-green
```
**Expected:** `GREEN`, and a recorded line `round 1: green again, …s after the break`.

## 7. Note

Two lines, in your own words. For example:
```bash
./scripts/gameday/gameday.sh note "R1 first signal: TargetDown on relay-2, ~20 s in; the work had already moved"
./scripts/gameday/gameday.sh note "R1 next time: want ... (or: nothing missing)"
```

**The question to answer in your notes:** the alert told you a relay was down, but did anything tell you whether that *mattered*? (Partitions owned stayed at 12, so it didn't, and the dashboard shows that.)
