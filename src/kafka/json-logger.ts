// A logger for Confluent's Kafka client that writes the way every other line
// in this project is written: one JSON object per line (fix 1, game days 1
// and 2).
//
// Without it, the client used its built-in logger, which hands an object to
// console.* and Node prints it across several lines:
//   { message: '...Disconnected...', fac: 'FAIL', timestamp: ..., name: '...' }
// During a broker outage the projector printed about 9,900 such lines in two
// minutes, burying the one-line JSON events that matter and breaking any
// tool that reads one event per line.
//
// What this does instead:
// - one JSON line per message, with the service's own fields and
//   "event":"kafka_client", so `grep '"event":"kafka_client"'` finds them;
// - WARN and above only (set with kafkaJS.logLevel = logLevel.WARN). INFO is
//   routine ("Producer connected") and the services log their own
//   connect/ready events already;
// - repeats limited: the same message (digits ignored, so "after 324523ms"
//   and "after 324528ms" count as one) is written at most once per window,
//   and the next line that is written says how many were skipped.
//
// The Logger interface (info/warn/error/debug/namespace/setLogLevel) and the
// logLevel numbers are from @confluentinc/kafka-javascript 1.11.0:
// types/kafkajs.d.ts and lib/kafkajs/_common.js.

import { KafkaJS } from '@confluentinc/kafka-javascript';

type Level = 'error' | 'warn' | 'info' | 'debug';
const LEVEL_NUMBER: Record<Level, number> = { error: 1, warn: 2, info: 3, debug: 4 }; // KafkaJS.logLevel

export interface JsonKafkaLoggerOptions {
  repeatWindowMs?: number; // default 30 s
  maxKeys?: number; // distinct messages tracked for repeats (default 100)
  now?: () => number; // for tests
  write?: (line: string) => void; // for tests; default console.log
}

export class JsonKafkaLogger implements KafkaJS.Logger {
  private level: number = LEVEL_NUMBER.warn;
  private readonly seen = new Map<string, { lastWritten: number; skipped: number }>();
  private readonly repeatWindowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly write: (line: string) => void;

  // The fields every line of this service starts with, e.g.
  // { relay: 'relay-1' } or { svc: 'projector' }.
  private readonly base: Record<string, string>;

  // Plain fields, no TypeScript parameter properties: the monitor's Kafka
  // worker also runs this file under Node's type stripping, which rejects them.
  constructor(base: Record<string, string>, opts: JsonKafkaLoggerOptions = {}) {
    this.base = base;
    this.repeatWindowMs = opts.repeatWindowMs ?? 30_000;
    this.maxKeys = opts.maxKeys ?? 100;
    this.now = opts.now ?? Date.now;
    this.write = opts.write ?? ((line) => console.log(line));
  }

  error(message: string, extra?: object): void {
    this.log('error', message, extra);
  }
  warn(message: string, extra?: object): void {
    this.log('warn', message, extra);
  }
  info(message: string, extra?: object): void {
    this.log('info', message, extra);
  }
  debug(message: string, extra?: object): void {
    this.log('debug', message, extra);
  }
  namespace(): KafkaJS.Logger {
    return this;
  }
  setLogLevel(level: KafkaJS.logLevel): void {
    this.level = level;
  }

  private log(level: Level, message: string, extra?: object): void {
    if (LEVEL_NUMBER[level] > this.level) return;
    const { fac, name } = (extra ?? {}) as { fac?: unknown; name?: unknown };
    const key = `${level}|${String(fac ?? '')}|${String(message).replace(/\d+/g, '#')}`;
    const now = this.now();
    const entry = this.seen.get(key);
    if (entry && now - entry.lastWritten < this.repeatWindowMs) {
      entry.skipped++;
      return;
    }
    const skipped = entry?.skipped ?? 0;
    this.seen.delete(key); // re-insert: Map order is then least recently written first
    this.seen.set(key, { lastWritten: now, skipped: 0 });
    if (this.seen.size > this.maxKeys) this.seen.delete(this.seen.keys().next().value!);
    this.write(
      JSON.stringify({
        t: new Date(now).toISOString(),
        ...this.base,
        event: 'kafka_client',
        level,
        ...(fac !== undefined ? { fac: String(fac) } : {}),
        ...(name !== undefined ? { client: String(name) } : {}),
        message: String(message),
        ...(skipped > 0 ? { repeatedSinceLast: skipped } : {}),
      }),
    );
  }
}
