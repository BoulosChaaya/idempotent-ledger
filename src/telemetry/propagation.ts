// Trace context across the two hops that no instrumentation covers:
// a Postgres row (the outbox) and a Kafka message (decision 0013).
//
//   API span ──writes──▶ outbox.trace_parent ──relay reads──▶ publish span
//        ──Kafka header "traceparent"──▶ projector process span
//
// W3C traceparent format: 00-<32 hex trace id>-<16 hex span id>-<2 hex flags>
// https://www.w3.org/TR/trace-context/#traceparent-header

import { type Context, context, propagation, ROOT_CONTEXT } from '@opentelemetry/api';

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

// The active span's context as a traceparent, or null when tracing is off
// (no SDK, so the propagator is a no-op) or there is no active span.
export function currentTraceParent(ctx: Context = context.active()): string | null {
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  const tp = carrier.traceparent;
  return tp !== undefined && TRACEPARENT.test(tp) ? tp : null;
}

// The context to parent a span on, from a stored or received traceparent.
// Anything malformed is ignored (a new root trace), never thrown: a bad
// header must not stop money from moving. Kafka header values arrive as
// Buffers.
export function contextFromTraceParent(value: string | Buffer | null | undefined): Context {
  const tp = Buffer.isBuffer(value) ? value.toString('utf8') : value;
  if (!tp || !TRACEPARENT.test(tp)) return ROOT_CONTEXT;
  return propagation.extract(ROOT_CONTEXT, { traceparent: tp });
}
