// Trace context through the hops no instrumentation covers (decision 0013):
// the outbox row and the traceparent string the relay and projector read.
// Uses a real in-memory OpenTelemetry SDK; no Jaeger needed. The full chain
// through Kafka is checked end to end by scripts/trace-check.sh.

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { context, propagation, ROOT_CONTEXT, SamplingDecision, SpanKind, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type pg from 'pg';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { contextFromTraceParent, currentTraceParent } from '../src/telemetry/propagation.js';
import { ignoreIncomingRequest, samplerFor } from '../src/telemetry/tracing.js';
import { fundedCustomer, newKey, testPool, transferOk } from './helpers.js';

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
let pool: pg.Pool;
let ledger: LedgerService;
const exporter = new InMemorySpanExporter();

async function traceParentsOf(transferId: string): Promise<(string | null)[]> {
  const { rows } = await pool.query<{ trace_parent: string | null }>(
    `SELECT trace_parent FROM outbox WHERE payload::jsonb->>'transfer_id' = $1 ORDER BY id`,
    [transferId],
  );
  return rows.map((r) => r.trace_parent);
}

beforeAll(() => {
  pool = testPool();
  ledger = new LedgerService(pool);
});

afterAll(async () => {
  await pool.end();
  trace.disable();
  context.disable();
  propagation.disable();
});

// Runs first, before any SDK is registered: the production default.
describe('tracing off (no SDK)', () => {
  it('writes no trace context to the outbox, and nothing breaks', async () => {
    expect(currentTraceParent()).toBeNull();
    const { id, source } = await fundedCustomer(ledger, 0n);
    const t = await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: source, toAccountId: id, amount: 5n });
    expect(await traceParentsOf(t.id)).toEqual([null, null]);
  });
});

describe('tracing on', () => {
  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    trace.setGlobalTracerProvider(
      new TracerProvider({ sampler: samplerFor(1), spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
    );
  });

  it("stores the transfer span's context in both outbox rows", async () => {
    exporter.reset();
    const { id, source } = await fundedCustomer(ledger, 0n);
    exporter.reset(); // only the next transfer's spans
    const t = await transferOk(ledger, { idempotencyKey: newKey(), fromAccountId: source, toAccountId: id, amount: 7n });

    const parents = await traceParentsOf(t.id);
    expect(parents).toHaveLength(2);
    for (const tp of parents) expect(tp).toMatch(TRACEPARENT);
    expect(parents[0]).toBe(parents[1]); // one transfer, one context for both entries

    const span = exporter.getFinishedSpans().find((s) => s.name === 'ledger.transfer')!;
    expect(span).toBeDefined();
    expect(parents[0]).toBe(`00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`);
    expect(span.attributes['ledger.transfer.status']).toBe(201);
    // No money or keys in span attributes.
    expect(Object.keys(span.attributes).sort()).toEqual(['ledger.transfer.replayed', 'ledger.transfer.status']);
  });

  it('a span started from a stored traceparent continues the same trace', () => {
    const tracer = trace.getTracer('test');
    const parent = tracer.startSpan('api');
    const tp = currentTraceParent(trace.setSpan(ROOT_CONTEXT, parent))!;
    // Kafka header values arrive as Buffers.
    const child = tracer.startSpan('relay send', { kind: SpanKind.PRODUCER }, contextFromTraceParent(Buffer.from(tp)));
    expect(child.spanContext().traceId).toBe(parent.spanContext().traceId);
    child.end();
    parent.end();
    const exported = exporter.getFinishedSpans().find((s) => s.name === 'relay send')!;
    expect(exported.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
  });

  it('ignores malformed trace context instead of failing', () => {
    for (const bad of [null, undefined, '', 'garbage', '00-xyz-abc-01', `01-${'a'.repeat(32)}-${'b'.repeat(16)}-01`]) {
      expect(contextFromTraceParent(bad)).toBe(ROOT_CONTEXT);
    }
  });
});

describe('sampling', () => {
  // TraceIdRatioBased decides from the trace id alone: the four 32-bit
  // chunks XORed together, against ratio × 2^32. Ids picked to fall on each
  // side of 0.5 (XOR = 1, and XOR = 0xffffffff).
  const below = '00000000000000000000000000000001';
  const above = '000000000000000000000000ffffffff';
  const decide = (traceId: string, callerSampled: boolean) =>
    samplerFor(0.5).shouldSample(
      contextFromTraceParent(`00-${traceId}-${'1'.repeat(16)}-${callerSampled ? '01' : '00'}`),
      traceId,
      'x',
      SpanKind.SERVER,
      {},
      [],
    ).decision;

  it("doesn't let a caller force sampling with the sampled flag", () => {
    expect(decide(above, true)).toBe(SamplingDecision.NOT_RECORD);
  });

  it('gives the same answer for the same trace in every service, whatever the flag', () => {
    expect(decide(below, true)).toBe(SamplingDecision.RECORD_AND_SAMPLED);
    expect(decide(below, false)).toBe(SamplingDecision.RECORD_AND_SAMPLED);
    expect(decide(above, false)).toBe(SamplingDecision.NOT_RECORD);
  });
});

describe('which requests are traced', () => {
  it('skips probes, scrapes and the dashboard polls, keeps writes and single reads', () => {
    expect(ignoreIncomingRequest({ method: 'GET', url: '/health' })).toBe(true);
    expect(ignoreIncomingRequest({ method: 'GET', url: '/metrics' })).toBe(true);
    expect(ignoreIncomingRequest({ method: 'GET', url: '/accounts?limit=20' })).toBe(true);
    expect(ignoreIncomingRequest({ method: 'GET', url: '/transfers?limit=20' })).toBe(true);
    expect(ignoreIncomingRequest({ method: 'POST', url: '/transfers' })).toBe(false);
    expect(ignoreIncomingRequest({ method: 'POST', url: '/accounts' })).toBe(false);
    expect(ignoreIncomingRequest({ method: 'GET', url: '/accounts/42' })).toBe(false);
  });
});
