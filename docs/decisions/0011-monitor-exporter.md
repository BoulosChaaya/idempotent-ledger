# 0011 — A small in-repo monitor exporter, with its own read-only role

- **Choice:** `src/monitor/`, a plain Node process (like the relays) that answers system-level questions at scrape time: outbox backlog and age per partition, partition ownership, projection lag, Kafka consumer lag, sum of balances. It connects as `ledger_monitor`, a role with column-level `SELECT` grants that is read-only and time-boxed at the role level.
- **Alternatives:**
  - **Compute these inside the API.** The API's pool is deliberately small and bounded (F12). Scrape queries would compete with transfers for connections, and an API outage would also blind the backlog view.
  - **Inside each relay.** A relay only knows its own partitions, and when every relay is down (F07) nothing reports the backlog. That's the moment it matters most.
  - **`postgres_exporter` with custom queries.** Prebuilt, but its custom-queries file is deprecated upstream. It's built for Postgres internals, typically connects with `pg_monitor`-level rights, and can't read Kafka offsets.
  - **`sql_exporter` (burningalchemist).** Generic and capable, but it's another image and config language for four queries. It still needs a separate Kafka lag exporter.
  - **Redpanda's own consumer-group metrics.** Those are opt-in broker settings; computing lag from offsets is the same few lines and works with any Kafka API broker.
- **Why:**
  - **Independent of the processes it watches:** it reports correctly when relays, the projector or the API are dead.
  - **Least privilege that tests can prove:** it can't read payloads, keys or transfer rows, and it can't write (`test/monitor.test.ts`).
  - **Cheap:** one snapshot per scrape for all gauges, reused for 1 s. Every query hits the relays' partial index or reads one row per account.
  - **Bounded:** each source gets 3 s, inside the 4 s scrape timeout, and a failed source drops its series and reports `monitor_source_up = 0`.
- **Kafka reads run in a child process (added after CI run 2 of PR #31):**
  - **What CI caught:** the monitor's integration test crashed with SIGSEGV when it ran before any consumer group existed (Redpanda was still creating `__consumer_offsets`).
  - **The cause, read in the client's source:** in `@confluentinc/kafka-javascript` 1.11.0, `src/common.cc` (`FromListConsumerGroupOffsetsResult`) reads `partitionList->cnt` without checking for null. When the group result carries a group-level error, that list is null and the process dies. No `try/catch` can stop a segfault.
  - **Why it matters here:** the same error happens whenever the group coordinator is unavailable, such as during a Redpanda restart (F09). An in-process call would kill the monitor during the very faults it exists to show.
  - **The fix:** `src/monitor/kafka-worker.ts` does the Kafka reads in a forked child. `kafka-lag-reader.ts` talks to it over IPC with a timeout, and when the child dies it reports Kafka as down for that scrape. It then starts a new child after an exponential backoff (1 s, doubling, capped at 30 s) and counts it in `monitor_kafka_worker_restarts_total`. This is the bulkhead pattern: one failing dependency can't sink the whole exporter.
  - **A child that is alive but not working is replaced too** (added after the game day smoke). In one of four CI runs, the Kafka source stayed down 300 s after Redpanda came back, while everything else had recovered. A child was only replaced when it exited, so a live child whose client never recovered, or whose request hung, kept the source down for good. Now a read that times out kills the child at once, and so do 3 failed reads in a row (`kafka_worker_recycled` in the log, with the reason). The exit handler counts it and starts a fresh child 1 s later. It skips the crash backoff on purpose: after a long outage, that backoff would reach 30 s and keep the source down that long after the broker was back. It can't become a fork loop, because it takes a timed-out read or 3 failed ones to recycle, and reads come once per scrape.
  - **A test proves it:** the child is killed with a real SIGSEGV, and the monitor keeps answering and replaces it (`test/monitor.test.ts`).
  - **Not fixed upstream** as of 1.11.0, the latest release (Oct 7, 2026). Reporting it upstream is listed in the session-2 runbook.
- **Cost:**
  - One more Node process (its memory goes in the laptop session-2 results) and one more DB role: adding a role means recreating the DB volume (`docker compose down -v`), as with every role before it.
  - The sums over `accounts` grow with the account count. Fine at thousands of accounts. At millions, swap them for a counter maintained in the write path.

References: https://prometheus.io/docs/instrumenting/writing_exporters/ · https://github.com/prometheus-community/postgres_exporter · https://www.postgresql.org/docs/17/ddl-priv.html (column privileges)

## Addendum: open transactions and lock waits (fix 7, game day 2)

Game day 2, round 5 left a `psql` session idle in a transaction, holding a row lock. Writes on that account stopped, and nothing in the monitoring said why: no metric looked at open transactions or lock waits.

- **What the monitor now exports:**
  - `ledger_db_oldest_transaction_seconds{application_name, state}`: one series, the age of the oldest open transaction in the ledger database and who holds it.
  - `ledger_db_lock_waiters`: sessions waiting for a lock right now.
- **How it reads them without seeing other sessions' SQL:** Postgres shows another session's `xact_start`, `state` and wait columns only to roles with `pg_read_all_stats`. That role would also let the monitor read every session's SQL text, which can hold literal values. So instead:
  - a `SECURITY DEFINER` function, `monitor_db_activity()` (migration 0008), runs as a dedicated `NOLOGIN` role, `ledger_stats`, that has `pg_read_all_stats`
  - the function returns only the numbers above
  - its `search_path` is pinned
  - only `ledger_monitor` may execute it

  The migrator is a member of `ledger_stats` so the migration can create the function as that role. That's created in `db/init/00-roles.sh`, so a fresh volume is needed (`docker compose down -v`), as with every role change.
- **`application_name` is set by the client**, so the function cuts it to 32 characters. There is only ever one series, so a client can't inflate the metric's cardinality.
- **Alerts:**
  - `WritesBlockedByOpenTransaction` (critical): a transaction open more than 10 s, while sessions waited on a lock at some sample in the last 30 s, for 10 s. It names the holder's application and state.
  - `LongOpenTransaction` (warning): any transaction open more than 2 minutes.
