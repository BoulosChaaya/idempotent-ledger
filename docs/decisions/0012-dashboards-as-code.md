# 0012 — Grafana dashboards as code, checked by a test

- **Choice:**
  - Grafana `grafana/grafana:13.2.5`. Its data source and its one dashboard are provisioned from files in git, mounted read-only.
  - The dashboard can't be saved from the UI (`allowUiUpdates: false`, `editable: false`).
  - A Vitest test checks that every metric a panel or alert rule queries is one the code exports.
- **Alternatives:**
  - **Build the dashboard in the UI and export it now and then.** That's the common way. It drifts: the copy in git and the one people look at diverge, and nobody reviews a change made in the UI.
  - **Generate the JSON from code (Grafonnet, the Grafana Foundation SDK).** Better at scale, with reusable panels across many services. For one dashboard it adds a language and a build step; plain JSON reviewed in PRs is enough.
  - **Prometheus's own UI only.** Fine for one query at a time, but nothing shows the whole pipeline at once, which is what an incident needs (the game day in 5f).
- **Why:**
  - **The dashboard is part of the system's design,** so it goes through the same review as the code it watches.
  - **A rename can't fail silently.** Prometheus answers a query for a metric that doesn't exist with an empty result, not an error, so the test is the only thing standing between a rename and a dead panel or a dead alert.
  - **Debug order.** Correctness first, then where the event is stuck, then what clients see, then which component, then which process. Each row answers the question the one above it raises.
- **Watch:**
  - Grafana keeps the admin password in its own database after the first start. Changing `GRAFANA_ADMIN_PASSWORD` later does nothing until the `grafana` volume is recreated (`docker compose down -v`).
  - The image version comes from release notes and Renovate update PRs; CI is what proves it pulls and starts.

References: https://grafana.com/docs/grafana/latest/administration/provisioning/ · https://grafana.com/docs/grafana/latest/observability-as-code/ · https://prometheus.io/docs/prometheus/latest/querying/basics/
