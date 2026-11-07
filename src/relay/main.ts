// Relay process entry point: `node dist/relay/main.js` (compose services relay-1..3).
// A plain Node process, not Nest: it serves no HTTP, so a DI container would add
// startup time and memory without adding anything.

import { hostname } from 'node:os';
import { announceChaos } from '../chaos/flags.js';
import { KafkaPublisher } from './publisher.js';
import { Relay } from './relay.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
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

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(JSON.stringify({ t: new Date().toISOString(), relay: relayId, event: 'shutdown', signal }));
    // Graceful: finish the batch in hand, release locks, leave membership.
    // A hard kill (SIGKILL) skips this; Postgres frees the locks anyway (F13).
    relay.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await relay.start(); // returns at once; logs publisher_connected, session_open, ownership
  console.log(JSON.stringify({ t: new Date().toISOString(), relay: relayId, event: 'started' }));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
