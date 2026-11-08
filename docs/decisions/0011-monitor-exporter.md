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
- **Cost:**
  - One more Node process (its memory goes in the laptop session-2 results) and one more DB role: adding a role means recreating the DB volume (`docker compose down -v`), as with every role before it.
  - The sums over `accounts` grow with the account count. Fine at thousands of accounts. At millions, swap them for a counter maintained in the write path.

References: https://prometheus.io/docs/instrumenting/writing_exporters/ · https://github.com/prometheus-community/postgres_exporter · https://www.postgresql.org/docs/17/ddl-priv.html (column privileges)
