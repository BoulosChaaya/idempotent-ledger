import { context } from '@opentelemetry/api';
import { getRPCMetadata, RPCType } from '@opentelemetry/core';
import type { FastifyInstance } from 'fastify';

// The HTTP instrumentation sees raw URLs only. This hook tells it the route
// TEMPLATE Fastify matched, which it uses for the span name and http.route
// ("POST /transfers", "GET /accounts/:id"): the same cardinality rule as the
// metrics (observability-design.md §3). It's the documented hand-off for
// frameworks without their own instrumentation.
// https://github.com/open-telemetry/opentelemetry-js/tree/main/experimental/packages/opentelemetry-instrumentation-http
export function nameHttpSpansByRoute(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', async (req) => {
    const rpc = getRPCMetadata(context.active());
    if (rpc?.type === RPCType.HTTP && req.routeOptions.url) rpc.route = req.routeOptions.url;
  });
}
