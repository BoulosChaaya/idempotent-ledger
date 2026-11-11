import { KafkaJS } from '@confluentinc/kafka-javascript';
import { JsonKafkaLogger } from '../kafka/json-logger.js';
import { type Link, type Span, SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import pg from 'pg';
import { contextFromTraceParent } from '../telemetry/propagation.js';
import { applyBatch, type BatchItem, entryPostedEvent } from './apply.js';

// Consumes ledger.entries and maintains the projection (outbox-design.md §5).
//
// Per batch (up to MAX_BATCH messages of one Kafka partition): parse → apply
// in one DB transaction → THEN commit the Kafka offset after the batch's last
// message. Never the other way round: committing first and crashing before the
// DB commit would lose events. The order chosen can only cause a redelivery,
// and the seq rule turns redeliveries into counted duplicates (F11).
//
// Batching was added after the first laptop chaos run (F13): one transaction
// and one offset commit per EVENT kept the projector far behind the writers
// (~615 events/s in), so audits saw lag. The rule itself is unchanged.

// Several Kafka partitions are processed at once. Safe: an account's events
// all live in one Kafka partition (key = account id), so concurrent batches
// never touch the same account.
const PARTITIONS_CONCURRENTLY = 3;
const MAX_BATCH = 200;

export interface ProjectorOptions {
  databaseUrl: string;
  brokers: string[];
  topic: string;
  groupId: string;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  observer?: ProjectorObserver;
}

// Metrics seam (observability-design.md §3): main.ts plugs Prometheus in,
// tests and the core logic don't need to know it exists.
export interface ProjectorObserver {
  // One DB transaction committed for a batch: wall time including retries.
  batchCommitted(seconds: number, size: number): void;
  // An event was applied: how long after the ledger transaction that wrote it.
  eventApplied(lagSeconds: number): void;
}

// No-op unless tracing is on (src/telemetry/tracing.ts).
const tracer = trace.getTracer('idempotent-ledger');

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const backoffMs = (attempt: number): number => Math.random() * Math.min(5_000, 100 * 2 ** attempt);

export class Projector {
  readonly stats = { applied: 0, duplicate: 0, early: 0, rejected: 0, batches: 0, dbRetries: 0 };
  private readonly pool: pg.Pool;
  private readonly consumer: KafkaJS.Consumer;
  private readonly log: (event: string, fields?: Record<string, unknown>) => void;
  private stopping = false;

  constructor(private readonly opts: ProjectorOptions) {
    this.log =
      opts.log ??
      ((event, fields = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'projector', event, ...fields })));
    this.pool = new pg.Pool({
      connectionString: opts.databaseUrl,
      max: PARTITIONS_CONCURRENTLY + 1, // one per concurrent batch, plus a spare
      connectionTimeoutMillis: 2_000,
      application_name: 'projector',
    });
    // An idle client erroring (Postgres restart) must not crash the process.
    this.pool.on('error', (err) => this.log('pool_error', { error: err.message }));
    const kafka = new KafkaJS.Kafka({
      kafkaJS: {
        brokers: opts.brokers,
        clientId: 'projector',
        connectionTimeout: 3_000,
        authenticationTimeout: 2_000,
        retry: { retries: 1, initialRetryTime: 300, maxRetryTime: 1_000 },
        // One JSON line per client message, WARN and up, repeats limited (fix 1).
        logger: new JsonKafkaLogger({ svc: 'projector' }),
        logLevel: KafkaJS.logLevel.WARN,
      },
    });
    this.consumer = kafka.consumer({
      kafkaJS: {
        groupId: opts.groupId,
        // A brand-new group starts at the oldest event, so a fresh projection
        // replays the whole history.
        fromBeginning: true,
        // Offsets are committed by hand, after the DB commit (see above).
        autoCommit: false,
      },
      // Messages handed to eachBatch at most at a time (client default: 32).
      'js.consumer.max.batch.size': MAX_BATCH,
    });
  }

  async start(): Promise<void> {
    for (let attempt = 0; !this.stopping; attempt++) {
      try {
        await this.consumer.connect();
        break;
      } catch (err) {
        const wait = backoffMs(attempt);
        this.log('kafka_connect_failed', { error: (err as Error).message, retryInMs: Math.round(wait) });
        await sleep(wait);
      }
    }
    if (this.stopping) return;
    await this.consumer.subscribe({ topics: [this.opts.topic] });
    this.log('started', { topic: this.opts.topic, group: this.opts.groupId });
    // Each Kafka partition's messages arrive in log order within a batch and
    // batch after batch, which is what the seq rule expects.
    void this.consumer.run({
      partitionsConsumedConcurrently: PARTITIONS_CONCURRENTLY,
      eachBatch: (p) => this.handleBatch(p),
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    try {
      await this.consumer.disconnect();
    } catch {
      // already disconnected
    }
    await this.pool.end();
  }

  private async handleBatch({ batch }: KafkaJS.EachBatchPayload): Promise<void> {
    const { topic, partition, messages } = batch;
    if (messages.length === 0) return;

    const items: BatchItem[] = messages.map((message) => {
      const raw = message.value?.toString() ?? '';
      try {
        const parsed = entryPostedEvent.safeParse(JSON.parse(raw));
        if (parsed.success) return { event: parsed.data };
        return { reject: { partition, offset: message.offset, raw, reason: String(parsed.error) } };
      } catch {
        return { reject: { partition, offset: message.offset, raw, reason: 'not JSON' } };
      }
    });

    // Tracing (decision 0013): one CONSUMER span per message, a child of the
    // relay's send span from the message's traceparent header, so it lands in
    // the transfer's own trace. One batch span holds the DB work (the pg
    // queries nest under it) and LINKS to every message's context: a batch
    // has many parents, and links are how OpenTelemetry records fan-in.
    const messageSpans: (Span | null)[] = messages.map((m) => {
      const header = m.headers?.traceparent;
      const raw = Array.isArray(header) ? header[0] : header;
      if (raw === undefined) return null;
      return tracer.startSpan(
        `process ${topic}`,
        {
          kind: SpanKind.CONSUMER,
          attributes: {
            'messaging.system': 'kafka',
            'messaging.operation.type': 'process',
            'messaging.destination.name': topic,
            'messaging.destination.partition.id': String(partition),
            'messaging.kafka.offset': Number(m.offset),
            'messaging.consumer.group.name': this.opts.groupId,
          },
        },
        contextFromTraceParent(typeof raw === 'string' || Buffer.isBuffer(raw) ? raw : null),
      );
    });
    const links: Link[] = messageSpans.flatMap((sp) => (sp ? [{ context: sp.spanContext() }] : []));

    let result: Awaited<ReturnType<typeof applyBatch>> | undefined;
    const started = performance.now();
    const batchSpan = tracer.startSpan('projector.apply_batch', {
      links,
      attributes: { 'messaging.batch.message_count': messages.length, 'messaging.destination.partition.id': String(partition) },
    });
    try {
      await context.with(trace.setSpan(context.active(), batchSpan), () =>
        this.withDbRetry(async (client) => {
          result = await applyBatch(client, items);
        }),
      );
    } catch (err) {
      batchSpan.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      for (const sp of messageSpans) sp?.end();
      throw err;
    } finally {
      batchSpan.end();
    }
    const { counts, outcomes } = result!;
    // Each event's outcome on its own span (applied / duplicate / early).
    // Rejects have no outcome (not parsed), so walk items and outcomes together.
    let k = 0;
    items.forEach((item, i) => {
      const sp = messageSpans[i];
      if ('event' in item) {
        sp?.setAttribute('ledger.projector.outcome', outcomes[k++] ?? 'unknown');
      } else {
        sp?.setAttribute('ledger.projector.outcome', 'rejected');
      }
      sp?.end();
    });
    this.observe(items, outcomes, (performance.now() - started) / 1000);
    this.stats.batches++;
    this.stats.applied += counts.applied;
    this.stats.duplicate += counts.duplicate;
    this.stats.early += counts.early;
    this.stats.rejected += counts.rejected;
    if (counts.duplicate + counts.early + counts.rejected > 0) {
      this.log('skipped', { partition, first: messages[0]!.offset, size: messages.length, ...counts });
    }

    // The DB transaction is committed; now the offset after the batch's last
    // message. If this commit fails, the batch comes again later and every
    // event in it is counted as a duplicate.
    const last = messages[messages.length - 1]!;
    try {
      await this.consumer.commitOffsets([{ topic, partition, offset: (BigInt(last.offset) + 1n).toString() }]);
    } catch (err) {
      this.log('offset_commit_failed', { partition, offset: last.offset, error: (err as Error).message });
    }
  }

  private observe(items: BatchItem[], outcomes: string[], seconds: number): void {
    const observer = this.opts.observer;
    if (!observer) return;
    observer.batchCommitted(seconds, items.length);
    // outcomes line up with the parsed events, in order (apply.ts).
    const events = items.flatMap((i) => ('event' in i ? [i.event] : []));
    const now = Date.now();
    events.forEach((e, i) => {
      if (outcomes[i] !== 'applied') return;
      const written = Date.parse(e.created_at);
      // Same host clock for writer and projector here; across machines this
      // would also include clock skew.
      if (Number.isFinite(written)) observer.eventApplied(Math.max(0, (now - written) / 1000));
    });
  }

  // Postgres down or restarting: keep retrying THIS message with backoff. The
  // projection lags but never skips an event because the database blinked.
  private async withDbRetry(fn: (client: pg.PoolClient) => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (this.stopping) throw new Error('stopping'); // not committed → redelivered after restart
      let client: pg.PoolClient | undefined;
      try {
        client = await this.pool.connect();
        await fn(client);
        client.release();
        return;
      } catch (err) {
        client?.release(err as Error); // discard a possibly broken connection
        this.stats.dbRetries++;
        const wait = backoffMs(attempt);
        this.log('db_retry', { error: (err as Error).message, retryInMs: Math.round(wait) });
        await sleep(wait);
      }
    }
  }
}
