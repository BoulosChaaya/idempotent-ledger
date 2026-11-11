# Game day

**Machine:** HP dv6 (i7-2630QM, 4 cores, 8 GB), Ubuntu, Docker Compose.
**Goal:** break the running system on purpose, one piece at a time, and handle each break the way an operator would. You find it on the dashboards, confirm it in the logs and traces, fix it with one command, and check that everything is healthy again.
**Time:** about an hour for rounds 1–3 or for rounds 4–6. Setup takes 5 minutes, and each round 10–15 minutes. Play them as two games, each starting with `up` and ending with `end`.

The chaos scenarios (Phase 4) proved the system survives these faults. They were run by scripts and judged by the audit. Here a person runs them, and the question changes from "did it survive?" to "would you have known, and how fast?"

Every command runs from `~/Downloads/idempotent-ledger`. Every expected time below is counted from the moment `break` returns. If what you see differs from what a step says, write it down with `note` and keep going. The difference is a finding, and findings are what this game is for.

---

## The rules

1. **One round at a time, and each one starts from green.** `break` refuses to run unless the green check passes.
2. **Look before you dig.** Start with the dashboards and alerts (step 3), which is what you'd have at 3 am. Logs and traces come after (step 4).
3. **Fix with the command the round gives.** During the game, don't use `docker compose up` or `restart` on a service. They would recreate it without tracing. The fixes use `start` and `unpause`, which keep the same container.
4. **Two lines of notes per round**, saved with `note`. They become the incident reports afterwards.

## The commands

| Command | What it does |
|---|---|
| `./scripts/gameday/gameday.sh up` | Fresh stack with everything watched, plus a light, steady load: 4 clients, about 20 transfers a second, retrying like correct clients. |
| `./scripts/gameday/gameday.sh status` | The green check, printed once. |
| `./scripts/gameday/gameday.sh wait-green` | The green check every 5 s until everything passes (gives up after 5 minutes). |
| `./scripts/gameday/gameday.sh break N` | Breaks round N. Only works from green. |
| `./scripts/gameday/gameday.sh note "…"` | Saves one line in this game's notes, tagged with the open round. |
| `./scripts/gameday/gameday.sh end` | Stops the load cleanly, runs the full audit, and prints the command whose output you send Claude. |

**The green check** reads seven things, each printed as `ok` or `NO`:

| Check | Green means |
|---|---|
| Services | All 12 are running (none stopped or paused). |
| Partitions | All 12 outbox partitions are owned, by 3 relays. |
| Outbox | The oldest unpublished event is under 10 s old. |
| Projection lag | Fewer than 1,000 ledger entries are waiting to be projected (the alert's line). |
| Open transactions | None has been open for 10 s or more. The API's own transactions last milliseconds, so a long one is a session holding its locks. |
| Alerts | None firing. |
| Load | The load generator is still running. |

The last line is `GREEN` or `NOT GREEN`.

**Round timing is recorded for you.** After `break`, the script runs the green check in the background every 5 s. It writes two lines to the game's `rounds.txt`: when the system first went NOT green (and which check failed first), and when it turned green again. Those are the system's own times, so it doesn't matter when you run `status` yourself.

**Logs since the break.** `./scripts/gameday/gameday.sh since` prints the last break's time. The rounds' log commands use it, as `docker compose logs --since "$(./scripts/gameday/gameday.sh since)" …`, so they show exactly what happened from the break on, however long you take to reach that step.

## Where to look: four browser tabs

Open these once `up` finishes, and keep them open for the whole game.

| Tab | Address | What it's for |
|---|---|---|
| **Operator page** | http://127.0.0.1:3002 | One screen, refreshes every 5 s. The quick "is anything wrong?" view. |
| **Grafana** | http://127.0.0.1:3001 | The **Ledger pipeline** dashboard: every metric over time. User `admin`. Password: `grep '^GRAFANA_ADMIN_PASSWORD=' .env \| cut -d= -f2` |
| **Alerts** | http://127.0.0.1:9090/alerts | Prometheus's alert list. Each rule is **Inactive** (green), **Pending** (yellow: the condition is true but hasn't lasted long enough yet) or **Firing** (red). |
| **Traces** | http://127.0.0.1:16686 | Jaeger. One trace per sampled transfer, from the API to the projection. 20% of transfers are traced. |

**Grafana layout**, top to bottom. The rounds name panels by row:

| Row | Panels |
|---|---|
| **Correctness: these must never change** | Ledger sum (I1), Max owners per partition (A8), New balance mismatches, Partitions owned, Relays live, Firing alerts |
| **Pipeline: outbox → relays → Redpanda → projector** | Outbox unsent rows per partition, Oldest unsent row age, Partitions owned per relay, Transfer written → balance projected, Projection lag, Projector Kafka lag |
| **API** | Transfers by outcome, POST /transfers latency, DB pool, HTTP errors and client hang-ups by route |
| **Relays and projector** | Events published per relay, Relay trouble, Projector events by result, Projector batch time |
| **Processes** | Scrape targets up, Event loop lag, Resident memory, Monitor sources |

Grafana refreshes every 5 s and shows the last 15 minutes. Leave it like that.

**What healthy looks like**, so you know it before anything breaks:
- **Operator page:** Ledger sum `0.00`. Firing alerts `0`. Partitions owned `12 / 12`. Outbox unsent and Kafka lag small (tens). Oldest unsent `0s`. Balances say `in sync`.
- **Grafana:** "Partitions owned per relay" shows three flat lines at 4. "Events published per relay" shows three similar lines. "Transfers by outcome" shows one `created` line around 20/s.
- **Alerts tab:** every rule Inactive.

## Each round has the same seven steps

1. **Green.** Run `status`. Don't start until it says `GREEN`.
2. **Break.** Run `break N`. It prints the time and stops.
3. **Look.** The round lists what to watch, in the order it will happen, with times.
4. **Dig.** Confirm the cause in the logs or a trace. The round gives the commands and what they print.
5. **Fix.** The round gives one command.
6. **Green again.** Run `wait-green`. It closes the round. Its timing is already recorded.
7. **Note.** Two `note` lines: what told you first, and what you'd want next time.

## Before the game

### 1. Get the code and rebuild

#### Terminal
```bash
cd ~/Downloads/idempotent-ledger
git checkout main
git pull
docker compose --profile test --profile chaos build
```
**Expected:** the build ends without errors. The load generator changed in this PR, so the rebuild is needed. `.env` is the one from laptop session 2. Nothing new goes in it.

### 2. Close anything else heavy

This is the full stack with everything watched: the same set as the observed runs in session 2, plus a steady load for an hour. Close other Docker stacks (`docker ps` should list nothing before `up`) and extra browser tabs.

### 3. Start the game

#### Terminal
```bash
./scripts/gameday/gameday.sh up
```
**Expected**, after 2–4 minutes:
```
ok: 12 partitions owned by 3 relays (…s)
== start load: 4 clients, ~20 transfers/s, until you run 'end' (3 h at most)
ok: load running (…s)
…  game gameday-… started

Where to look …
```
Open the four tabs and log in to Grafana. Then:

#### Terminal
```bash
./scripts/gameday/gameday.sh wait-green
```
**Expected:** the last line is `GREEN`. The first check or two can say `NO` while Prometheus collects its first samples. That's normal.

Spend two minutes looking at the healthy state in each tab before round 1.

## The rounds

| Round | What breaks | Heals by itself? | Guide |
|---|---|---|---|
| 1 | A relay is killed | The work, yes, within 1–2 s. The relay stays down until restarted. | [round-1.md](round-1.md) |
| 2 | A relay freezes, its connection still open | **Partly.** Its work moves after about 15 s. The frozen process stays frozen until unpaused. | [round-2.md](round-2.md) |
| 3 | Redpanda (Kafka) stops | No. Writes keep working, but nothing is delivered until it's back. | [round-3.md](round-3.md) |
| 4 | The projector stops | No. Events wait in Redpanda, and the projection stops moving. | [round-4.md](round-4.md) |
| 5 | A forgotten transaction holds a row lock | No. Writes almost stop. WritesBlockedByOpenTransaction names the holder at 26–29 s. | [round-5.md](round-5.md) |
| 6 | The monitor stops | No. The ledger is fine, but most dashboards and alerts go blind. CorrectnessChecksBlind (critical) says so at about 35 s. | [round-6.md](round-6.md) |

Rounds 1–3 were game 1 ([incident reports](../incidents/README.md)). Rounds 4–6 are game 2: `break 4`, `break 5`, `break 6` in one game.

## After the game

### Terminal
```bash
./scripts/gameday/gameday.sh end
```
**Expected**, after a minute or two: the load summary (every transfer `201`, `gave up 0`), the alerts that fired during the game, the rounds with their recovery times, your notes, then the audit ending with `AUDIT PASSED`. The last lines are:
```
To send Claude, run this and send everything it prints:
  cat gameday-runs/gameday-…/load-summary.txt gameday-runs/gameday-…/alerts-fired.txt gameday-runs/gameday-…/rounds.txt gameday-runs/gameday-…/notes.txt gameday-runs/gameday-…/audit.txt
```
Run that `cat` line and send Claude everything it prints. Add any screenshots you took.

When you've finished looking, remove the stack:
```bash
docker compose --profile chaos down -v
```

## If something goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `A game is already running` | The last game didn't reach `end` | `./scripts/gameday/gameday.sh end` (add `FORCE=1` in front if a round is still open) |
| `Not green. A round starts only from green.` | Something is still recovering, or wasn't fixed | Read the `NO` lines, fix that, run `wait-green` |
| `NO  load generator not running` | The load stopped (laptop slept, or 3 h passed) | `end`, then `up` for a new game |
| Grafana says invalid password | Grafana volume from before session 2 | `docker compose --profile chaos down -v`, then `up` again |
| `port is already allocated` | Another stack is running | `docker ps`, stop it |
