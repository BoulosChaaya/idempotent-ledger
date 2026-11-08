// Monitor process entry point: `node dist/monitor/main.js` (compose service "monitor").
//
// A small exporter for SYSTEM-level signals that no single service can report
// about itself: outbox backlog, relay membership, projection lag, Kafka consumer
// lag and the ledger invariants (observability-design.md §4, decision 0011).
// It connects as ledger_monitor: read-only, column-level grants, short timeouts.

import { KafkaJS } from '@confluentinc/kafka-javascript';
import { Gauge } from '@prometheus-io/client';
import pg from 'pg';
import { closeServer, metricsPort, newRegistry, serveMetrics } from '../metrics/metrics.js';
import { type DbSnapshot, type KafkaPartitionLag, readDb, readKafkaLag } from './snapshot.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// A scrape must answer within Prometheus's 4 s timeout even when Kafka hangs
// (broker down, F09): give up on a source after 3 s and report it as down.
function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const log = (event: string, fields: Record<string, unknown> = {}): void =>
  console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'monitor', event, ...fields }));

async function main(): Promise<void> {
  const topic = process.env.KAFKA_TOPIC || 'ledger.entries';
  const groupId = process.env.KAFKA_GROUP_ID || 'projector';

  const pool = new pg.Pool({
    connectionString: required('DATABASE_URL'),
    max: 2,
    connectionTimeoutMillis: 2_000,
    idleTimeoutMillis: 30_000,
    // The role also sets these (db/init/00-roles.sh); repeated here so a
    // misconfigured role can't make a scrape hang or write.
    statement_timeout: 2_000,
    application_name: 'monitor',
  });
  pool.on('error', (err) => log('pool_error', { error: err.message }));

  const kafka = new KafkaJS.Kafka({
    kafkaJS: {
      brokers: required('KAFKA_BROKERS').split(','),
      clientId: 'monitor',
      connectionTimeout: 3_000,
      authenticationTimeout: 2_000,
      retry: { retries: 1, initialRetryTime: 300, maxRetryTime: 1_000 },
    },
  });
  const admin = kafka.admin();
  let adminConnected = false;
  const connectAdmin = async (): Promise<void> => {
    try {
      await admin.connect();
      adminConnected = true;
      log('kafka_connected');
    } catch (err) {
      log('kafka_connect_failed', { error: (err as Error).message });
    }
  };

  // ---- one snapshot per scrape --------------------------------------------
  // Every gauge's collect() awaits the same snapshot, so a scrape costs one
  // set of queries however many gauges there are. Reused for 1 s, so two
  // Prometheus servers (or a curl) scraping together don't double the load.
  type Snap = { db: DbSnapshot | null; kafka: KafkaPartitionLag[] | null };
  let cached: { at: number; value: Promise<Snap> } | null = null;
  const snapshot = (): Promise<Snap> => {
    if (cached && Date.now() - cached.at < 1_000) return cached.value;
    const value = (async (): Promise<Snap> => {
      const [db, lag] = await Promise.all([
        within(3_000, 'postgres read', readDb(pool)).catch((err: unknown) => {
          log('db_read_failed', { error: (err as Error).message });
          return null;
        }),
        within(
          3_000,
          'kafka read',
          (async () => {
            if (!adminConnected) await connectAdmin();
            if (!adminConnected) return null;
            return readKafkaLag(admin, topic, groupId);
          })(),
        ).catch((err: unknown) => {
          log('kafka_read_failed', { error: (err as Error).message });
          return null;
        }),
      ]);
      return { db, kafka: lag };
    })();
    cached = { at: Date.now(), value };
    return value;
  };

  // A failed source REMOVES its series (reset) instead of repeating stale
  // values, and flips monitor_source_up to 0. Stale numbers that look healthy
  // are worse than a gap that looks like a problem.
  const registry = newRegistry('monitor');
  const gauge = (name: string, help: string, labelNames: string[], fill: (g: Gauge<string>, s: Snap) => void): void => {
    new Gauge({
      name,
      help,
      labelNames,
      registers: [registry],
      async collect() {
        const s = await snapshot();
        this.reset();
        fill(this, s);
      },
    });
  };

  gauge('monitor_source_up', 'Whether the monitor could read each source at this scrape (1) or not (0)', ['source'], (g, s) => {
    g.set({ source: 'postgres' }, s.db ? 1 : 0);
    g.set({ source: 'kafka' }, s.kafka ? 1 : 0);
  });
  gauge('ledger_outbox_unsent_events', 'Outbox rows not yet published, per outbox partition', ['partition'], (g, s) => {
    for (const b of s.db?.backlog ?? []) g.set({ partition: String(b.partition) }, b.unsent);
  });
  gauge(
    'ledger_outbox_oldest_unsent_age_seconds',
    'Age of the oldest unpublished outbox row per partition (0 = nothing waiting)',
    ['partition'],
    (g, s) => {
      for (const b of s.db?.backlog ?? []) g.set({ partition: String(b.partition) }, b.oldestAgeSeconds);
    },
  );
  gauge('ledger_relays_live', 'Relay sessions holding a membership lock', [], (g, s) => {
    if (s.db) g.set(s.db.relaysLive);
  });
  gauge('ledger_partitions_owned', 'Outbox partitions with a live owner (12 when healthy)', [], (g, s) => {
    if (s.db) g.set(s.db.partitionsOwned);
  });
  gauge('ledger_partition_max_owners', 'Most sessions holding any one partition lock (must be <= 1, audit A8)', [], (g, s) => {
    if (s.db) g.set(s.db.maxOwnersPerPartition);
  });
  // Cents fit a float64 exactly up to 2^53 (~90 trillion dollars).
  gauge('ledger_balance_sum_cents', 'Sum of every account balance (must be 0, invariant I1)', [], (g, s) => {
    if (s.db) g.set(Number(s.db.ledgerSum));
  });
  gauge('ledger_projection_lag_entries', 'Ledger entries not yet reflected in the projection', [], (g, s) => {
    if (s.db) g.set(Number(s.db.projectionLagEntries));
  });
  gauge('ledger_projector_counter', 'Durable projector totals from projector_counters (survive restarts)', ['name'], (g, s) => {
    for (const [name, value] of Object.entries(s.db?.projectorCounters ?? {})) g.set({ name }, Number(value));
  });
  gauge('ledger_projector_kafka_lag_messages', 'Kafka messages the projector group has not committed past', ['partition'], (g, s) => {
    for (const p of s.kafka ?? []) g.set({ partition: String(p.partition) }, p.lag);
  });

  const server = await serveMetrics(registry, metricsPort());
  log('started', { port: metricsPort(), topic, groupId });

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log('shutdown', { signal });
    Promise.allSettled([closeServer(server), pool.end(), adminConnected ? admin.disconnect() : Promise.resolve()]).then(() =>
      process.exit(0),
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
