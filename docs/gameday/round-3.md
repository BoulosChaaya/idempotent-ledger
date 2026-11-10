# Round 3: Redpanda (Kafka) stops

**What breaks:** Redpanda, the Kafka broker between the relays and the projector, is stopped. This is a broker outage, a network partition from the broker, or a botched upgrade.
**Heals by itself?** No. Nothing can be delivered until Redpanda is back. But writes are **not** affected: the API commits each transfer and its events to Postgres in one transaction, and the events wait in the outbox. The cost is delay, never loss.
**Where this was proven:** chaos scenario F09 ([docs/chaos/F09-redpanda-restart.md](../chaos/F09-redpanda-restart.md)): a 20 s outage, writes answered `201` throughout, every event delivered once afterwards. This round keeps it down longer, long enough for the slower alerts to fire.

**Hold it for at least 2 minutes before fixing.** Some signals take that long, and they're part of the round.

---

## 1. Green

```bash
./scripts/gameday/gameday.sh status
```
**Expected:** seven `ok` lines, then `GREEN`.

## 2. Break

```bash
./scripts/gameday/gameday.sh break 3
```
This one takes up to 10 s to return: `docker compose stop` gives Redpanda time to shut down cleanly. **Expected:** `round 3: broken`. Note the time.

## 3. Look

In the order it happens:

| When | Where | What you'll see |
|---|---|---|
| from 0 s | Grafana → API → **Transfers by outcome** | No change: one `created` line around 20/s, and no `retryable`. **Writes keep working.** `status` shows the load still at all `201`, `retries {}`. |
| 0–10 s | Grafana → Relays and projector → **Events published per relay** | All three lines fall to 0. |
| 0–10 s | Grafana → Pipeline → **Outbox unsent rows, per partition** | All 12 lines climb together. |
| 0–10 s | **Oldest unsent row age**, Grafana and operator page | Climbs about 1 s per second. |
| 0–10 s | Grafana → Pipeline → **Projection lag** | Climbs about 40 entries a second (20 transfers/s × 2 entries each). On the operator page, balances change from `in sync` to `N behind`. |
| 5–10 s | Operator page **Kafka lag**, and Grafana → **Projector Kafka lag** | `no data`. The monitor can't reach Kafka, so it drops the series rather than show a stale number that looks healthy. Grafana → Processes → **Monitor sources** shows `kafka` at 0. |
| 10–15 s | Grafana → Relays and projector → **Relay trouble** | `publish failures` appear for each relay. A send gives up after the producer's 10 s timeout, then the relay waits (up to 5 s) and tries the same rows again. |
| 15–30 s | Alerts tab | **TargetDown** for `redpanda:9644` and **MonitorSourceDown** for `kafka` turn **Firing** (18–21 s and 21–29 s in two CI runs). |
| ~60–70 s | Alerts tab | **OutboxStalled**: Pending once the oldest row passes 30 s, then Firing 30 s later. |
| ~90–100 s | Alerts tab | **ProjectionLagging**: Pending once the lag passes 1,000 entries (about 25 s in), then Firing after a minute above it. |
| throughout | Operator page **Write → projected p95** | `idle`: nothing is being projected, so there's nothing to measure. |

**What you won't see:** TransfersRetryable (the API never sheds a request), PartitionsUnowned (the relays are alive and own their partitions, they just can't deliver), or any change in **Ledger sum**.

## 4. Dig

**What are the relays saying?**
```bash
docker compose logs --since "$(./scripts/gameday/gameday.sh since)" relay-1 | grep '"event":"publish_failed"' | tail -3
```
**Expected:** lines like
```
{"t":"…","relay":"relay-1","event":"publish_failed","partition":0,"rows":1,"error":"Local: Message timed out","retryInMs":60}
```
`Local: Message timed out` is the Kafka client giving up after its 10 s limit. The rows stay unmarked, and the same rows are retried next. Across the three relays, expect roughly one line every 4 s in total.

**What is the projector doing?**
```bash
docker compose logs --since "$(./scripts/gameday/gameday.sh since)" projector | tail -5
```
**Expected:** the projector is still running, but its log is flooded. Instead of one JSON line per event like the relays, you'll see blocks spread over several lines, each starting with `{`. These come from the Kafka client library's built-in logger, reporting that it can't reach the broker. The first ones look like this:
```
{
  message: '[thrd:redpanda:9092/0]: redpanda:9092/0: Disconnected: connection closed by peer: receive 0 after POLLIN (after 324523ms in state UP)',
  fac: 'FAIL',
  timestamp: 1794261030116,
  name: 'projector#consumer-1'
}
```
Then come reconnect failures, over and over. In two CI runs it printed about 9,800 and 9,900 lines in 2 minutes. The projector itself is fine: it reconnects by itself when the broker is back, and doesn't need restarting.

**This flood is a finding.** Write it down in step 7. Logs that scream during an outage bury the one line that matters, and multi-line blocks break any tool that reads one event per line. Fixing it comes after the game, as its own PR.

**Is it stopped?**
```bash
docker compose ps -a redpanda
```
**Expected:** `Exited (0)`. A clean stop, unlike round 1's `137`.

**One transfer's view (Jaeger tab).** A relay tracing a send that failed marks that span as an error. Search:
- **Service:** `ledger-relay`
- **Tags:** `error=true`
- **Lookback:** Last 15 Minutes
- Find Traces.

**Expected:** many traces with errors marked in red. In CI the search hit its limit at 100, with over 250 failed send spans between them. Every attempt re-sends the waiting rows, and each traced row records its own failed span. Open one:
- `ledger.transfer`: the API writing the transfer.
- One or more red `send ledger.entries` spans: the failed attempts. Click one to see `Local: Message timed out`.
- A gap.
- Once Redpanda is back, a successful `send` and the projector's `process ledger.entries`.

## 5. Fix

```bash
docker compose start redpanda
```
**Expected:**
- Redpanda is healthy within about 6 s (F09). The relays publish the whole backlog, so **Events published per relay** spikes and **Outbox unsent** falls to near 0.
- The projector catches up, so **Projection lag** falls and balances return to `in sync`.
- **Write → projected p95** jumps to about the outage length for the next minute. Those events really did wait that long. It falls back as new, fast events replace them in the window.
- The alerts resolve as their conditions clear. In CI, TargetDown (Redpanda) cleared about 3 s after the fix, MonitorSourceDown about 9 s, OutboxStalled about 11 s, and ProjectionLagging once the projector caught up. Everything was green about 40 s after the fix.

**After the backlog is delivered:**
```bash
./scripts/gameday/gameday.sh slowest
```
**Expected:** waits about as long as the outage (126 s in CI, for a 120 s hold plus Redpanda's restart). Open one for the full story of a single transfer through the outage.

## 6. Green again

```bash
./scripts/gameday/gameday.sh wait-green
```
**Expected:** `GREEN`.

## 7. Note

```bash
./scripts/gameday/gameday.sh note "R3 first signal: ..."
./scripts/gameday/gameday.sh note "R3 next time: ..."
```

**The question to answer in your notes:** the alerts arrived one by one over about 90 s. If you were paged by just one of them, which would you want it to be, and does its name tell you that Kafka is the cause?

---

That was the last round of game 1. Go to [After the game](README.md#after-the-game) and run `end`. Rounds 4–6 are game 2, which starts with a fresh `up`.
