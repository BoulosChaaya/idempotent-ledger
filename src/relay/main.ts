// Relay process entry point: `node dist/relay/main.js` (compose services relay-1..3).
// A plain Node process, not Nest: it serves no HTTP API, so a DI container would
// add startup time and memory without adding anything.

// First: starts tracing (when configured) before pg and the Kafka client load.
import { shutdownTracing } from '../telemetry/tracing.js';
import type { Server } from 'node:http';
import { hostname } from 'node:os';
import { Gauge } from '@prometheus-io/client';
import { announceChaos } from '../chaos/flags.js';
import { closeServer, metricsPort, mirrorCounter, newRegistry, serveMetrics } from '../metrics/metrics.js';
import { KafkaPublisher } from './publisher.js';
import { Relay } from './relay.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// Exports the relay's own stats. Each relay is its own scrape target, so
// Prometheus adds instance="relay-2:9464"; no relay label is needed here.
// Backlog per partition is NOT measured here: when every relay is down (F07)
// that is exactly when nothing would report it. The monitor process owns it.
function relayMetrics(relay: Relay) {
  const registry = newRegistry('relay');
  const s = relay.stats;
  mirrorCounter(registry, 'relay_events_published_total', 'Outbox rows acknowledged by Redpanda', () => s.published);
  mirrorCounter(registry, 'relay_events_marked_total', 'Outbox rows marked sent after publishing', () => s.marked);
  mirrorCounter(
    registry,
    'relay_batches_fenced_total',
    'Batches published but not marked because partition ownership was lost (republished by the new owner)',
    () => s.fenced,
  );
  mirrorCounter(registry, 'relay_publish_failures_total', 'Batches whose publish failed and will be retried', () => s.publishFailures);
  mirrorCounter(registry, 'relay_session_resets_total', 'Postgres sessions lost; every partition is dropped and re-acquired', () => s.sessionResets);
  new Gauge({
    name: 'relay_partitions_owned',
    help: 'Outbox partitions this relay currently holds the lock for',
    registers: [registry],
    collect() {
      this.set(relay.owned.size);
    },
  });
  return registry;
}

async function main(): Promise<void> {
  const relayId = process.env.RELAY_ID || hostname();
  announceChaos(relayId);
  const relay = new Relay({
    relayId,
    databaseUrl: required('DATABASE_URL'),
    publisher: new KafkaPublisher({
      brokers: required('KAFKA_BROKERS').split(','),
      topic: process.env.KAFKA_TOPIC || 'ledger.entries',
      clientId: relayId,
    }),
  });
  let metricsServer: Server | undefined;

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(JSON.stringify({ t: new Date().toISOString(), relay: relayId, event: 'shutdown', signal }));
    // Graceful: finish the batch in hand, release locks, leave membership.
    // A hard kill (SIGKILL) skips this; Postgres frees the locks anyway (F13).
    relay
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

  metricsServer = await serveMetrics(relayMetrics(relay), metricsPort());
  await relay.start(); // returns at once; logs publisher_connected, session_open, ownership
  console.log(JSON.stringify({ t: new Date().toISOString(), relay: relayId, event: 'started' }));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
