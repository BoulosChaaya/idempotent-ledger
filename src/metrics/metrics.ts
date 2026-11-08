// Shared Prometheus plumbing for every process: api, relays, projector, monitor
// (observability-design.md §3, decision 0010).
//
// Each process gets its OWN registry (not the client's global one), so tests
// can create several services in one process without metrics colliding, and
// so nothing a library registers globally leaks into our output by accident.

import { createServer, type Server } from 'node:http';
import { collectDefaultMetrics, Counter, Registry } from '@prometheus-io/client';

export const DEFAULT_METRICS_PORT = 9464; // the port OpenTelemetry's Prometheus exporter uses too

export function newRegistry(service: string): Registry {
  const registry = new Registry();
  // Every series this process exports carries service="api" (or relay, …),
  // so one dashboard query can split by service without relying on job names.
  registry.setDefaultLabels({ service });
  // Node runtime health: event-loop lag, heap, GC, open handles, CPU.
  collectDefaultMetrics({ register: registry });
  return registry;
}

// Serves GET /metrics on its own port. Deliberately NOT on the API's port:
// the API port is published to the host, the metrics port isn't (compose.yaml).
// Only Prometheus, on the Compose network, can reach it. Metrics reveal
// internals (pool sizes, error rates, partition ownership) that clients have
// no business reading.
export function serveMetrics(registry: Registry, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => {
        res.writeHead(200, { 'content-type': registry.contentType }).end(body);
      },
      (err: unknown) => {
        // A failing collector must not take the process down; Prometheus
        // records the failed scrape and the target shows as unhealthy.
        console.error(JSON.stringify({ t: new Date().toISOString(), event: 'metrics_failed', error: String(err) }));
        res.writeHead(500).end();
      },
    );
  });
  // Bound how long a slow or stuck scraper can hold a socket.
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => resolve(server));
  });
}

export function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

// A Prometheus counter that mirrors an existing in-process total (the relay's
// and projector's `stats` objects). At each scrape it adds what grew since the
// last scrape, so the exported value always equals the stats value, and the
// code that does the work doesn't need to know metrics exist.
export function mirrorCounter(registry: Registry, name: string, help: string, read: () => number): void {
  let seen = 0;
  new Counter({
    name,
    help,
    registers: [registry],
    collect() {
      const now = read();
      if (now > seen) {
        this.inc(now - seen);
        seen = now;
      }
    },
  });
}

// Same, with one label whose values come from a fixed set of readers:
// e.g. projector_events_total{result="applied"|"duplicate"|…}.
export function mirrorLabeledCounter(
  registry: Registry,
  name: string,
  help: string,
  label: string,
  readers: Record<string, () => number>,
): void {
  const seen = new Map<string, number>();
  new Counter({
    name,
    help,
    labelNames: [label],
    registers: [registry],
    collect() {
      for (const [value, read] of Object.entries(readers)) {
        const now = read();
        const before = seen.get(value) ?? 0;
        // inc(0) still creates the series, so every label value shows from the
        // first scrape instead of appearing only after its first event.
        this.inc({ [label]: value }, Math.max(0, now - before));
        seen.set(value, Math.max(now, before));
      }
    },
  });
}

// Port from METRICS_PORT, or the default.
export function metricsPort(): number {
  const raw = process.env.METRICS_PORT;
  if (raw === undefined || raw === '') return DEFAULT_METRICS_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 65_535) throw new Error(`METRICS_PORT must be a port number, got "${raw}"`);
  return n;
}
