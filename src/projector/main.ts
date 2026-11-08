// Projector process entry point: `node dist/projector/main.js` (compose service "projector").

// First: starts tracing (when configured) before pg and the Kafka client load.
import { shutdownTracing } from '../telemetry/tracing.js';
import type { Server } from 'node:http';
import { Histogram, type Registry } from '@prometheus-io/client';
import { closeServer, metricsPort, mirrorCounter, mirrorLabeledCounter, newRegistry, serveMetrics } from '../metrics/metrics.js';
import { Projector, type ProjectorObserver } from './projector.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// The two histograms behind the observer seam.
function observer(registry: Registry): ProjectorObserver {
  // The pipeline's end-to-end SLI: transfer written → balance projected.
  // Covers outbox wait, relay, Redpanda and the projector together.
  const lag = new Histogram({
    name: 'projector_event_lag_seconds',
    help: 'Time from the ledger transaction that wrote an entry to the projector applying it',
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
    registers: [registry],
  });
  const batch = new Histogram({
    name: 'projector_batch_seconds',
    help: 'Wall time to apply one Kafka batch in Postgres, including DB retries',
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  const size = new Histogram({
    name: 'projector_batch_size',
    help: 'Messages per applied Kafka batch (max 200, decision 0009)',
    buckets: [1, 5, 10, 25, 50, 100, 150, 200],
    registers: [registry],
  });
  return {
    batchCommitted(seconds, n) {
      batch.observe(seconds);
      size.observe(n);
    },
    eventApplied(lagSeconds) {
      lag.observe(lagSeconds);
    },
  };
}

async function main(): Promise<void> {
  const registry = newRegistry('projector');
  const projector = new Projector({
    databaseUrl: required('DATABASE_URL'),
    brokers: required('KAFKA_BROKERS').split(','),
    topic: process.env.KAFKA_TOPIC || 'ledger.entries',
    groupId: process.env.KAFKA_GROUP_ID || 'projector',
    observer: observer(registry),
  });
  const s = projector.stats;
  // Counts since THIS process started. The durable totals (across restarts)
  // are in projector_counters, exported by the monitor.
  mirrorLabeledCounter(registry, 'projector_events_total', 'Events seen by this projector process, by result', 'result', {
    applied: () => s.applied,
    duplicate: () => s.duplicate,
    early: () => s.early,
    rejected: () => s.rejected,
  });
  mirrorCounter(registry, 'projector_batches_total', 'Kafka batches applied', () => s.batches);
  mirrorCounter(registry, 'projector_db_retries_total', 'Batch attempts retried because Postgres failed', () => s.dbRetries);

  let metricsServer: Server | undefined;
  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'projector', event: 'shutdown', signal }));
    projector
      .stop()
      .then(() => closeServer(metricsServer))
      .then(() => shutdownTracing())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  metricsServer = await serveMetrics(registry, metricsPort());
  await projector.start();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
