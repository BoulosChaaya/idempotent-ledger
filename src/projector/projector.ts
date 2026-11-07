import { KafkaJS } from '@confluentinc/kafka-javascript';
import pg from 'pg';
import { applyEvent, entryPostedEvent, recordReject } from './apply.js';

// Consumes ledger.entries and maintains the projection (outbox-design.md §5).
//
// Per message: parse → apply in one DB transaction → THEN commit the Kafka
// offset. Never the other way round: committing first and crashing before the
// DB commit would lose the event. The order chosen can only cause a
// redelivery, and applyEvent turns redeliveries into no-ops (F11).

export interface ProjectorOptions {
  databaseUrl: string;
  brokers: string[];
  topic: string;
  groupId: string;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const backoffMs = (attempt: number): number => Math.random() * Math.min(5_000, 100 * 2 ** attempt);

export class Projector {
  readonly stats = { applied: 0, duplicate: 0, early: 0, rejected: 0, dbRetries: 0 };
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
      max: 2,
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
    // One message at a time per partition (the default), so each partition is
    // applied in log order, which is what the seq rule expects.
    void this.consumer.run({ eachMessage: (p) => this.handle(p) });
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

  private async handle({ topic, partition, message }: KafkaJS.EachMessagePayload): Promise<void> {
    const raw = message.value?.toString() ?? '';
    const parsed = (() => {
      try {
        return entryPostedEvent.safeParse(JSON.parse(raw));
      } catch {
        return { success: false as const, error: new Error('not JSON') };
      }
    })();

    await this.withDbRetry(async (client) => {
      if (!parsed.success) {
        await recordReject(client, { partition, offset: message.offset, raw, reason: String(parsed.error) });
        this.stats.rejected++;
        this.log('rejected', { partition, offset: message.offset });
        return;
      }
      const outcome = await applyEvent(client, parsed.data);
      this.stats[outcome]++;
      if (outcome !== 'applied') {
        this.log(outcome, { account: parsed.data.account_id, seq: parsed.data.account_seq, partition, offset: message.offset });
      }
    });

    // The DB transaction is committed; now the offset. If this commit fails,
    // the message comes again later and is counted as a duplicate.
    try {
      await this.consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
    } catch (err) {
      this.log('offset_commit_failed', { partition, offset: message.offset, error: (err as Error).message });
    }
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
