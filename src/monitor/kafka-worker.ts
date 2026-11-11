// Child process that reads Kafka consumer lag for the monitor (decision 0011, "Kafka reads run in a child").
//
// WHY A CHILD PROCESS: the Kafka client's native binding (1.11.0) dereferences
// a null partition list when a consumer-group offset fetch returns a
// group-level error (src/common.cc, FromListConsumerGroupOffsetsResult: no
// check before partitionList->cnt). That is a segfault, not an exception:
// no try/catch can stop it, and it would kill the monitor during exactly the
// faults it exists to watch (Redpanda restarting, F09; a fresh stack before
// __consumer_offsets exists, which is how CI found it). Here, a crash kills
// only this child; the monitor reports kafka as down and starts a new one.
//
// Self-contained on purpose (no relative imports), so tests can run this file
// directly with Node's built-in TypeScript type stripping.

import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { JsonKafkaLogger as JsonKafkaLoggerClass } from '../kafka/json-logger.js';

// This file is also run directly as TypeScript (the tests fork it with Node's
// own type stripping, no build), where it runs as an ES module and a '.js'
// import isn't mapped to the '.ts' file next to it; built, it's CommonJS
// JavaScript. It's always the forked entry point, so process.argv[1] says
// which, and the one local module is imported with the matching extension.
async function loadJsonKafkaLogger(): Promise<typeof JsonKafkaLoggerClass> {
  const ext = (process.argv[1] ?? '').endsWith('.ts') ? '.ts' : '.js';
  const mod = (await import(`../kafka/json-logger${ext}`)) as typeof import('../kafka/json-logger.js');
  return mod.JsonKafkaLogger;
}

export interface KafkaPartitionLag {
  partition: number;
  lag: number; // messages in the log the consumer group hasn't committed past
}

// Messages between the monitor and this child (over the fork IPC channel).
export type WorkerRequest = { id: number; kind: 'lag' } | { id: number; kind: 'crash' };
export type WorkerReply = { id: number; ok: true; lag: KafkaPartitionLag[] } | { id: number; ok: false; error: string };

// Consumer lag per Kafka partition: log end offset minus the group's committed
// offset. A partition the group never committed counts from the log start.
// fetchOffsets for a group the cluster has never seen can crash the process
// natively (SIGSEGV in librdkafka; upstream confluent-kafka-javascript #374:
// "segmentation fault on fetchOffsets for unseen groups"). Game day 1 hit it
// at startup: the monitor asked about the projector's group 31 s before the
// projector first joined it. So the group's existence is checked first, with
// listGroups (a different request, ListGroups), and until it exists the lag
// is computed as for a group with nothing committed: from the start of each
// partition. The answer is the same; only the crashing call is skipped. Once
// seen, the group is remembered for this child's life. Fix 6.
export async function groupExists(admin: KafkaJS.Admin, groupId: string): Promise<boolean> {
  const { groups } = await admin.listGroups({ timeout: 2_000 });
  return groups.some((g) => g.groupId === groupId);
}

export async function readKafkaLag(
  admin: KafkaJS.Admin,
  topic: string,
  groupId: string,
  groupSeen: boolean,
): Promise<KafkaPartitionLag[]> {
  const [ends, committed] = await Promise.all([
    // READ_COMMITTED: the same view the projector's consumer has (librdkafka's
    // default isolation), so lag counts only messages it could actually read.
    admin.fetchTopicOffsets(topic, { timeout: 2_000, isolationLevel: KafkaJS.IsolationLevel.READ_COMMITTED }),
    groupSeen ? admin.fetchOffsets({ groupId, topics: [topic], timeout: 2_000 }) : Promise.resolve([]),
  ]);
  const byPartition = new Map<number, string>();
  for (const t of committed) {
    if (t.topic !== topic) continue;
    for (const p of t.partitions) byPartition.set(p.partition, p.offset);
  }
  return ends
    .map((e) => {
      const high = BigInt(e.high);
      const c = byPartition.get(e.partition);
      // "-1" (or missing) = nothing committed yet.
      const from = c === undefined || BigInt(c) < 0n ? BigInt(e.low) : BigInt(c);
      const lag = high > from ? high - from : 0n;
      return { partition: e.partition, lag: Number(lag) };
    })
    .sort((a, b) => a.partition - b.partition);
}

async function main(): Promise<void> {
  const send = (reply: WorkerReply): void => {
    process.send?.(reply);
  };
  const brokers = process.env.KAFKA_BROKERS;
  const topic = process.env.KAFKA_TOPIC || 'ledger.entries';
  const groupId = process.env.KAFKA_GROUP_ID || 'projector';
  if (!brokers || !process.send) {
    console.error('kafka-worker: run by the monitor (fork with IPC), with KAFKA_BROKERS set');
    process.exit(2);
  }

  const JsonKafkaLogger = await loadJsonKafkaLogger();
  const kafka = new KafkaJS.Kafka({
    kafkaJS: {
      brokers: brokers.split(','),
      clientId: 'monitor',
      connectionTimeout: 3_000,
      authenticationTimeout: 2_000,
      retry: { retries: 1, initialRetryTime: 300, maxRetryTime: 1_000 },
      // One JSON line per client message, WARN and up, repeats limited (fix 1).
      logger: new JsonKafkaLogger({ svc: 'monitor', part: 'kafka-worker' }),
      logLevel: KafkaJS.logLevel.WARN,
    },
  });
  const admin = kafka.admin();
  let groupSeen = false;
  let connected: Promise<void> | null = null;
  const ensureConnected = (): Promise<void> => {
    connected ??= admin.connect().catch((err: unknown) => {
      connected = null; // try again on the next request
      throw err;
    });
    return connected;
  };

  process.on('message', (msg: WorkerRequest) => {
    if (msg.kind === 'crash') {
      // Test seam only: proves the monitor survives this child dying the way
      // the native bug kills it. Ignored unless the parent set the env flag.
      if (process.env.KAFKA_WORKER_ALLOW_CRASH === '1') process.kill(process.pid, 'SIGSEGV');
      return;
    }
    // Test seam: a child that is alive but never answers, the way a stuck
    // client would look. Ignored unless the parent set the env flag.
    if (process.env.KAFKA_WORKER_TEST_HANG === '1') return;
    ensureConnected()
      .then(async () => {
        groupSeen ||= await groupExists(admin, groupId);
        return readKafkaLag(admin, topic, groupId, groupSeen);
      })
      .then(
        (lag) => send({ id: msg.id, ok: true, lag }),
        (err: unknown) => send({ id: msg.id, ok: false, error: (err as Error).message }),
      );
  });

  // The monitor exited or was killed: don't linger as an orphan.
  process.on('disconnect', () => process.exit(0));
}

// Only when run as a process, not when the monitor imports the types above.
if (process.argv[1] && /kafka-worker\.(js|ts)$/.test(process.argv[1])) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
