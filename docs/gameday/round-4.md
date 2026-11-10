# Round 4: the projector stops

**What breaks:** the projector, the service that reads events from Redpanda and keeps the projected balances up to date, is stopped. This is a crashed consumer, a bad deploy, or a consumer that someone scaled to zero.
**Heals by itself?** No. Nothing is lost: events keep arriving in Redpanda and wait there. But the projection stops moving until the projector is back.
**Where this was proven:** chaos scenario F11 ([docs/chaos/F11-projector-killed.md](../chaos/F11-projector-killed.md)). The projector was killed mid-batch and restarted, and the audit passed with 2 duplicates caught. This round uses a clean stop, and holds it long enough for the slow alert to fire.

**Hold it for at least 2 minutes before fixing.**

---

## 1. Green

```bash
./scripts/gameday/gameday.sh status
```
**Expected:** seven `ok` lines, then `GREEN`.

## 2. Break

```bash
./scripts/gameday/gameday.sh break 4
```
**Expected:** `round 4: broken`, and `Go look: docs/gameday/round-4.md, step 3`. Note the time.

## 3. Look

In the order it happens (times from CI):

| When | Where | What you'll see |
|---|---|---|
| from 0 s | Grafana → Relays and projector → **Events published per relay** | No change: about 39 events/s across the three relays. **The outbox side is fine.** Outbox unsent and Oldest unsent stay near 0. |
| from 0 s | Operator page **Kafka lag** and **Projection lag**, and Grafana → Pipeline | Both climb together at about 38/s. Kafka lag counts messages waiting in Redpanda. Projection lag counts ledger entries not yet in the projection. Here they're the same events seen from two ends. In CI both read **4,550** after 2 minutes. |
| from 0 s | Operator page **Balances** | Accounts change from `in sync` to `N behind`, and the numbers grow. |
| ~5 s | Operator page **Write → projected p95** | `no data`. That number comes from the projector, which isn't running. |
| ~5 s | Grafana → Processes → **Scrape targets up** | `projector projector:9464` drops to 0. |
| 15–25 s | Alerts tab | **TargetDown** for `projector:9464` turns **Firing** (18 s and 24 s in two CI runs). |
| ~90 s | Alerts tab | **ProjectionLagging** turns **Firing** (89 s in CI). The lag passed 1,000 entries at about 25 s, and the rule waits a minute above it. |

**What you won't see:** OutboxStalled or anything about the relays. The relays only need Redpanda, not the projector: Redpanda separates them.

## 4. Dig

**Stopped or crashed?**
```bash
docker compose ps -a projector
```
**Expected:** `Exited (0)`, a clean stop.

**Its last words:**
```bash
docker compose logs --tail 15 projector
```
**Expected:** a JSON line `"event":"shutdown","signal":"SIGTERM"` near the end. The Kafka client's own multi-line `{ message: …, fac: … }` blocks may come after it, as the consumer disconnects.

**Where the events are waiting.** The relays kept publishing, so they're in Redpanda, not Postgres:
```bash
docker compose exec postgres psql -U postgres -d ledger -tAc "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL"
```
**Expected:** a small number, close to 0. Compare it with the operator page's Kafka lag in the thousands.

## 5. Fix

```bash
docker compose start projector
```
**Expected:**
- The projector connects (a multi-line `Consumer connected` block in its log) and resumes from its last committed offset.
- It catches up fast. In CI, 4,550 events were applied within about 9 s, and ProjectionLagging resolved then.
- TargetDown resolves within about 5 s.
- Balances return to `in sync`.
- **Projector events by result** shows a spike of `applied`. In CI there were 0 `duplicate`: a clean stop commits its offsets on the way out. (F11's kill, with no clean stop, showed 2 duplicates, caught and not applied twice.)

## 6. Green again

```bash
./scripts/gameday/gameday.sh wait-green
```
**Expected:** `GREEN` (33 s after the fix in CI).

## 7. Note

```bash
./scripts/gameday/gameday.sh note "R4 first signal: ..."
./scripts/gameday/gameday.sh note "R4 next time: ..."
```

**The question to answer in your notes:** Kafka lag and Projection lag climbed together here. In round 3 only Projection lag climbed, and Kafka lag showed `no data`. How do those two numbers, read together, tell you which side of Redpanda is broken?
