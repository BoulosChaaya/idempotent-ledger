# 0014 — A server-rendered, read-only operator page (Next.js 16), as a backend-for-frontend

- **Choice:**
  - `dashboard/`: a separate Next.js 16.4.5 app with its own lockfile and image.
  - One page, rendered on the server per request. It reads from the ledger API (two new read-only list endpoints) and from Prometheus (the monitor's numbers), and refreshes every 5 s.
- **Alternatives:**
  - **More Grafana panels.** Grafana is built for time series. "Ledger balance beside projected balance, per account, with a verdict" is a table of current rows, which Grafana can show only through a SQL data source. That means giving Grafana database credentials, which is a second path into the ledger, and a broad one.
  - **A client-side SPA calling the API and Prometheus from the browser.** Both would have to be reachable from the browser (published, CORS, more attack surface), and their addresses would ship in the bundle.
  - **Reading Postgres directly from Next.js.** It would duplicate the API's queries and give a UI process DB credentials. Going through the API keeps one owner per table.
  - **A pnpm workspace with the ledger.** The two share no code. Separate lockfiles keep the ledger image free of React and Next, and the dashboard image free of Kafka's native client.
- **Why:**
  - **The question a reviewer actually asks** (is the money right, is anything stuck) fits one page, and the projection-vs-ledger column shows the outbox design working, per account.
  - **Server-rendered** means the browser receives only HTML. The API and Prometheus stay on the internal network, and nothing secret or internal can leak into a JavaScript bundle (`server-only` enforces it at build time).
- **Security:**
  - Read-only end to end.
  - A CSP with a per-request nonce and no inline anything.
  - No framework banner, `no-store` caching, and Next.js telemetry off.
  - Bound to 127.0.0.1.
  - `scripts/dashboard-check.sh` checks the headers and that no internal address reaches the page.
- **Cost:**
  - One more image to build: Next's build is the slowest step on the dv6.
  - Two more API endpoints to keep bounded, and one index on `transfers`, which costs a little on every insert.
  - Version 16 changed Next.js APIs (proxy.ts replaced middleware), so every API used here was checked against the docs bundled with 16.4.5, not from memory.

References: dashboard/node_modules/next/dist/docs (Next.js 16.4.5) · https://github.com/vercel/next.js/tree/v16.4.5/examples/with-docker · https://samnewman.io/patterns/architectural/bff/ · https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP
