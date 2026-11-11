// Fix 1: the Kafka client's messages as one JSON line each, WARN and up,
// with repeats limited. No broker needed: the logger is called the way the
// client calls it (message, { fac, timestamp, name }).

import { describe, expect, it } from 'vitest';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { JsonKafkaLogger } from '../src/kafka/json-logger.js';

function setup(windowMs = 30_000) {
  let now = 1_000_000;
  const lines: string[] = [];
  const logger = new JsonKafkaLogger({ svc: 'projector' }, { repeatWindowMs: windowMs, now: () => now, write: (l) => lines.push(l) });
  logger.setLogLevel(KafkaJS.logLevel.WARN);
  return { logger, lines, advance: (ms: number) => (now += ms) };
}

const fail = (ms: number) => [`redpanda:9092/0: Disconnected (after ${ms}ms in state UP)`, { fac: 'FAIL', timestamp: 1, name: 'projector#consumer-1' }] as const;

describe('JsonKafkaLogger', () => {
  it('writes one JSON line, with the service fields and the client message', () => {
    const { logger, lines } = setup();
    logger.error(...fail(324523));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(JSON.parse(lines[0]!)).toMatchObject({
      svc: 'projector',
      event: 'kafka_client',
      level: 'error',
      fac: 'FAIL',
      client: 'projector#consumer-1',
      message: 'redpanda:9092/0: Disconnected (after 324523ms in state UP)',
    });
  });

  it('drops INFO and DEBUG at the WARN level the services set', () => {
    const { logger, lines } = setup();
    logger.info('Producer connected', { fac: 'BINDING' });
    logger.debug('fetch', { fac: 'FETCH' });
    logger.warn('Broker transport failure', { fac: 'FAIL' });
    expect(lines.map((l) => JSON.parse(l).level)).toEqual(['warn']);
  });

  it('writes the same message once per window, then says how many it skipped', () => {
    const { logger, lines, advance } = setup(30_000);
    for (let i = 0; i < 500; i++) {
      logger.error(...fail(324523 + i)); // digits differ, same message
      advance(100); // 500 messages over 50 s
    }
    // Written at 0 s and 30 s; the second says how many were skipped between.
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!).repeatedSinceLast).toBe(299);
  });

  it('keeps different messages apart', () => {
    const { logger, lines } = setup();
    logger.error(...fail(1));
    logger.error('Connect to ipv4#172.18.0.3:9092 failed: Connection refused', { fac: 'FAIL' });
    logger.warn(...fail(2));
    expect(lines).toHaveLength(3);
  });
});
