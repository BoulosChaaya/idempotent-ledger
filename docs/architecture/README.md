# Architecture diagrams

Five diagrams of the system at commit `97a85e5`, made with [Archify](https://github.com/tt-a1i/archify) (commit `7e45f36`). Each one is a single self-contained HTML file. GitHub shows HTML as source, so clone the repo (or download the file) and open it in a browser. Every box links to the lines of code it's drawn from.

| Diagram | What it shows | Read it when |
|---|---|---|
| [ledger-architecture.html](ledger-architecture.html) | Every service in Compose and what talks to what: API, Postgres, 3 relays, Redpanda, projector, monitor, Prometheus, Grafana, Jaeger, operator page | first, for the map |
| [transfer-workflow.html](transfer-workflow.html) | One `POST /transfers` inside the API: validate, claim the key, lock, write, store the answer, and every way out (replay, 400, 422, 404/409, 503) | studying the idempotency rules and the error codes |
| [transfer-sequence.html](transfer-sequence.html) | One transfer end to end, in time order: the one write transaction, NOTIFY, relay read, publish, fenced mark, projector apply, offset commit | studying why the order of COMMIT, publish and offset commit matters |
| [ledger-dataflow.html](ledger-dataflow.html) | Where a transfer's data lands: idempotency keys, ledger tables, outbox, topic, projection, and what the monitor reads | studying what's stored where |
| [event-lifecycle.html](event-lifecycle.html) | The states of one `entry.posted` event: unsent, in Kafka, applied, and the side paths (backing off, fenced, early, duplicate, rejected) | studying at-least-once delivery and how repeats are dropped |

## Regenerating

The inputs are in [`source/`](source). With Archify checked out, from the repo root:

```bash
node <archify>/bin/archify.mjs finalize <type> docs/architecture/source/<name>.json \
  docs/architecture/<name>.html --repo-root . --quality showcase
```

`<type>` is `architecture`, `workflow`, `sequence`, `dataflow` or `lifecycle`. If the code moves, update the line numbers in `sources` and the `revision` in `meta.repository` first, so the links still point at the right lines.
