// OpenTelemetry tracing for every process (observability-design.md §9, decision 0013).
//
// IMPORT THIS FIRST in each entry point (api, relay, projector): the HTTP
// and pg instrumentations patch those modules when they're loaded, so the
// SDK must start before anything requires `http` or `pg`.
//
// Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set. Then nothing starts: no
// SDK, no exporter, no instrumentation, so plain runs (and the Phase 4 chaos
// evidence) pay nothing. The OpenTelemetry API calls in the code become
// no-ops, and no trace context is written to the outbox.

import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace';

let sdk: NodeSDK | undefined;

function sampleRatio(): number {
  const raw = process.env.OTEL_TRACES_SAMPLER_ARG;
  const n = raw === undefined || raw === '' ? 1 : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`OTEL_TRACES_SAMPLER_ARG must be 0..1, got "${raw}"`);
  return n;
}

// Sampling by trace id ratio, and NEVER trusting the caller's sampled flag:
// remote parents go through the same ratio. The ratio is a function of the
// trace id, so the relay and projector reach the same decision as the API did
// for the same transfer: whole traces or none. A client can't force 100%
// sampling (a cheap way to load the tracing backend) by sending "sampled" in
// its traceparent. Exported for test/tracing.test.ts.
export function samplerFor(ratio: number): ParentBasedSampler {
  const byTraceId = new TraceIdRatioBasedSampler(ratio);
  return new ParentBasedSampler({
    root: byTraceId,
    remoteParentSampled: byTraceId,
    remoteParentNotSampled: byTraceId,
  });
}

// Requests that are never traced: probes, scrapes, and the read-only lists
// the operator page polls every 5 s (2 traces per refresh, all night, which
// buried the transfers in Jaeger's search on the first laptop run). Reads of
// one account (GET /accounts/:id) and every write stay traced.
// Exported for test/tracing.test.ts.
export function ignoreIncomingRequest(req: { method?: string | undefined; url?: string | undefined }): boolean {
  const path = (req.url ?? '').split('?')[0];
  if (path === '/health' || path === '/metrics') return true;
  return req.method === 'GET' && (path === '/accounts' || path === '/transfers');
}

export function tracingEnabled(): boolean {
  return sdk !== undefined;
}

function start(): void {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_SDK_DISABLED === 'true') return;

  sdk = new NodeSDK({
    // service.name comes from OTEL_SERVICE_NAME (compose.yaml), the
    // standard variable, so every backend labels the spans the same way.
    // Batched export; the queue is bounded (2,048 spans by default) and drops
    // when full, so a slow or dead tracing backend can never block a transfer
    // or grow memory without limit.
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
    sampler: samplerFor(sampleRatio()),
    // W3C trace context only. No baggage: baggage from an HTTP caller would
    // be stored in the outbox and forwarded to Kafka verbatim, which is a
    // channel for untrusted data into every downstream service.
    textMapPropagator: new W3CTraceContextPropagator(),
    // Traces only. Metrics stay with Prometheus (decision 0010); logs stay on stdout.
    metricReaders: [],
    logRecordProcessors: [],
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: ignoreIncomingRequest,
        // The only outgoing HTTP is the exporter's own; never trace it.
        disableOutgoingRequestInstrumentation: true,
      }),
      new PgInstrumentation({
        // Only queries that are part of a traced operation. Without this the
        // relays' polling (every second, per partition) and the monitor would
        // each start thousands of one-span traces.
        requireParentSpan: true,
        // Never put bind values (amounts, ids, keys) in spans.
        enhancedDatabaseReporting: false,
      }),
    ],
  });
  sdk.start();
}

// Flush buffered spans on shutdown, bounded so a dead backend can't block exit.
export async function shutdownTracing(): Promise<void> {
  if (!sdk) return;
  await Promise.race([sdk.shutdown().catch(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
}

start();
