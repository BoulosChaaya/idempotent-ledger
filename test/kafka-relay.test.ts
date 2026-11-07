// Relay → real Redpanda → a real consumer. Runs where KAFKA_BROKERS is set
// (the Compose test service, so CI and the laptop); skipped elsewhere.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import type pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { KafkaPublisher } from '../src/relay/publisher.js';
import { Relay } from '../src/relay/relay.js';
import { fundedCustomer, newKey, testPool, transferOk } from './helpers.js';

const brokers = process.env.KAFKA_BROKERS;
const relayUrl = process.env.RELAY_DATABASE_URL;
const topic = 'ledger.entries';

describe.skipIf(!brokers)('relay with real Redpanda', () => {
  let pool: pg.Pool;
  let ledger: LedgerService;

  beforeAll(() => {
    pool = testPool(5);
    ledger = new LedgerService(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('every event arrives; one account → one Kafka partition, in account_seq order', async () => {
    const accts = await Promise.all(Array.from({ length: 3 }, () => fundedCustomer(ledger, 10_000n)));
    for (let i = 0; i < 15; i++) {
      const from = accts[i % 3]!;
      const to = accts[(i + 1) % 3]!;
      await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: from.id, toAccountId: to.id, amount: 2n });
    }
    const ours = new Set(accts.map((a) => a.id.toString()));
    // 3 funding transfers + 15 transfers, each touching 2 accounts, 1 of them ours for funding.
    const expected = 3 + 15 * 2;

    const received: { account: string; seq: number; kafkaPartition: number }[] = [];
    const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: brokers!.split(',') } });
    const consumer = kafka.consumer({ kafkaJS: { groupId: `test-${newKey()}`, fromBeginning: true } });
    await consumer.connect();
    await consumer.subscribe({ topics: [topic] });
    void consumer.run({
      eachMessage: async ({ partition, message }) => {
        const e = JSON.parse(message.value!.toString()) as { account_id: string; account_seq: string };
        if (ours.has(e.account_id)) received.push({ account: e.account_id, seq: Number(e.account_seq), kafkaPartition: partition });
      },
    });

    const relay = new Relay({
      relayId: 'test-kafka-relay',
      databaseUrl: relayUrl!,
      publisher: new KafkaPublisher({ brokers: brokers!.split(','), topic, clientId: 'test-kafka-relay' }),
      pollMs: 100,
      rebalanceMs: 100,
      log: () => {},
    });
    await relay.start();
    try {
      const deadline = Date.now() + 45_000;
      while (received.length < expected && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    } finally {
      await relay.stop();
      await consumer.disconnect();
    }

    expect(received).toHaveLength(expected); // nothing lost, nothing doubled
    for (const a of ours) {
      const mine = received.filter((r) => r.account === a);
      expect(new Set(mine.map((r) => r.kafkaPartition)).size).toBe(1);
      expect(mine.map((r) => r.seq)).toEqual(mine.map((_, i) => i + 1));
    }
  }, 60_000);
});
