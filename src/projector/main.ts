// Projector process entry point: `node dist/projector/main.js` (compose service "projector").

import { Projector } from './projector.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

async function main(): Promise<void> {
  const projector = new Projector({
    databaseUrl: required('DATABASE_URL'),
    brokers: required('KAFKA_BROKERS').split(','),
    topic: process.env.KAFKA_TOPIC || 'ledger.entries',
    groupId: process.env.KAFKA_GROUP_ID || 'projector',
  });

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(JSON.stringify({ t: new Date().toISOString(), svc: 'projector', event: 'shutdown', signal }));
    projector.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await projector.start();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
