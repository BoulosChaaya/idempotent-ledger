# 0010 — Prometheus metrics with `@prometheus-io/client`, pulled on an internal port

- **Choice:**
  - Prometheus pull model; each process serves `GET /metrics` on port 9464, which Compose doesn't publish.
  - Client: `@prometheus-io/client` 0.16.1, the Prometheus project's Node client.
  - One registry per process with a `service` default label, not the global registry.
- **Alternatives:**
  - `prom-client`: the long-standing community client. Its npm page now marks every version deprecated, with the note that it was replaced by `@prometheus-io/client` (the same code, moved to the Prometheus GitHub org, same API). A deprecated package gets no security fixes.
  - OpenTelemetry metrics SDK with its Prometheus exporter: one SDK for traces and metrics. It adds a translation layer (OTel instruments → Prometheus types) and a larger dependency tree for no gain here: Prometheus is the only metrics backend.
  - Push to a Pushgateway: meant for short-lived batch jobs, not long-running services. It hides a dead process, because its last pushed values stay.
- **Why:**
  - **Pull** makes a dead process visible by itself (`up == 0`), which is half of what chaos scenarios need to show.
  - **A separate port** keeps operational data off the client-facing port without needing auth on `/metrics`.
  - **A per-process registry** lets tests boot several services in one process without metric-name collisions.
  - **Traces stay with OpenTelemetry** (PR 5c): that's where OTel is the standard, and context propagation through Kafka is the hard part it solves.
- **Watch:** the new client is at 0.x. Pin the exact version and re-check the changelog before upgrading.

References: https://www.npmjs.com/package/prom-client (deprecation notice) · https://github.com/prometheus/client_js · https://prometheus.io/docs/instrumenting/clientlibs/
