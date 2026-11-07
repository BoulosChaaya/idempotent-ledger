import { KafkaJS } from '@confluentinc/kafka-javascript';

// One outbox row as the relay reads it.
export interface OutboxRow {
  id: string;
  partition: number;
  aggregate_id: string; // account id: the Kafka message key
  payload: string; // the event JSON, published as-is
}

// The relay depends on this interface, not on Kafka, so its ownership and
// fencing logic can be tested against a fake (test/relay.test.ts).
export interface Publisher {
  connect(): Promise<void>;
  // Resolves only when EVERY row is acknowledged; throws otherwise. The relay
  // then marks all rows or none, which is always a valid acked prefix.
  publish(rows: OutboxRow[]): Promise<void>;
  disconnect(): Promise<void>;
}

export interface KafkaPublisherOptions {
  brokers: string[];
  topic: string;
  clientId: string;
}

// Confluent's client (librdkafka underneath), decision 0002.
export class KafkaPublisher implements Publisher {
  private readonly producer: KafkaJS.Producer;

  constructor(private readonly opts: KafkaPublisherOptions) {
    const kafka = new KafkaJS.Kafka({
      kafkaJS: {
        brokers: opts.brokers,
        clientId: opts.clientId,
        // Keep each connect attempt short; the relay's own loop retries with
        // backoff for as long as it takes (relay.ts connectPublisher), so a
        // stop or a restart is never stuck behind the client's internal retries.
        connectionTimeout: 3_000,
        authenticationTimeout: 2_000, // no SASL here; the client bounds connect by the sum of both
        retry: { retries: 1, initialRetryTime: 300, maxRetryTime: 1_000 },
      },
    });
    this.producer = kafka.producer({
      kafkaJS: {
        // Idempotent producer: broker-side dedupe of the producer's own
        // retries, and per-partition order kept across those retries.
        idempotent: true,
        acks: -1, // all in-sync replicas (one on the laptop)
        maxInFlightRequests: 5, // the maximum idempotence allows
        // The topic is created explicitly (compose "topics" service). A typo
        // in the name must fail, not silently create a new topic.
        allowAutoTopicCreation: false,
      },
      // librdkafka settings outside the kafkaJS block:
      // fail a send after 10 s instead of the 5 min default, so a Redpanda
      // outage turns into a quick retry loop with backoff (F9), not a hang.
      'message.timeout.ms': 10_000,
      'linger.ms': 5,
    });
  }

  connect(): Promise<void> {
    return this.producer.connect();
  }

  async publish(rows: OutboxRow[]): Promise<void> {
    if (rows.length === 0) return;
    // Key = account id: every event of one account lands in the same Kafka
    // partition (murmur2, Java-compatible default), in the order sent.
    await this.producer.send({
      topic: this.opts.topic,
      messages: rows.map((r) => ({ key: r.aggregate_id, value: r.payload })),
    });
  }

  disconnect(): Promise<void> {
    return this.producer.disconnect();
  }
}
