import type { Server } from 'node:http';
import { Global, Inject, Injectable, Module, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Counter, Gauge, Histogram, type Registry } from '@prometheus-io/client';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { PG_POOL } from '../db/db.module.js';
import { closeServer, newRegistry, serveMetrics } from './metrics.js';

// HTTP status → business outcome of POST /transfers. One place, read from the
// response, so no controller or error-filter code has to remember to count.
const TRANSFER_OUTCOME: Record<number, string> = {
  201: 'created',
  400: 'validation_failed',
  404: 'account_not_found',
  409: 'insufficient_funds',
  422: 'idempotency_key_reused',
  503: 'retryable',
};

// Status recorded for a request whose client closed the connection before
// the response was sent (nginx's convention). Not an error the server made:
// the request may even have committed. It means a client gave up waiting.
const CLIENT_CLOSED = 499;

@Injectable()
export class ApiMetrics implements OnModuleInit, OnApplicationShutdown {
  readonly registry: Registry = newRegistry('api');
  private server: Server | undefined;

  // RED metrics (Rate, Errors, Duration) per route. Labels use the route
  // TEMPLATE (/accounts/:id), never the raw URL: one series per account id
  // would grow without bound and eventually take Prometheus down.
  private readonly httpDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request latency, from Fastify receiving the request to the response being sent',
    labelNames: ['method', 'route', 'status_code'],
    // Covers the design's own limits: pool wait 2 s (F12), statement timeout 5 s.
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  private readonly transfers = new Counter({
    name: 'ledger_transfer_requests_total',
    help: 'POST /transfers answers by outcome; replayed="true" means served from the idempotency record',
    labelNames: ['outcome', 'replayed'],
    registers: [this.registry],
  });

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
  ) {
    const p = this.pool;
    // Pool saturation is the leading signal for F12: "waiting" climbs before
    // requests start timing out into 503s.
    new Gauge({
      name: 'db_pool_connections',
      help: 'API Postgres pool: total open, idle, and requests waiting for a connection',
      labelNames: ['state'],
      registers: [this.registry],
      collect() {
        this.set({ state: 'total' }, p.totalCount);
        this.set({ state: 'idle' }, p.idleCount);
        this.set({ state: 'waiting' }, p.waitingCount);
      },
    });
    new Gauge({
      name: 'db_pool_max',
      help: 'API Postgres pool size limit (DB_POOL_MAX)',
      registers: [this.registry],
      collect() {
        this.set(p.options.max ?? 10);
      },
    });
  }

  // Runs before Fastify is ready (hooks can't be added after), in the app and
  // in tests alike, so tests exercise the same hook production runs.
  //
  // Two ways a request ends, each counted once (fix 8, game day 2 round 5):
  // - a response that finished sending: onResponse, with its status;
  // - a client that hung up first: Node's ServerResponse emits 'close' with
  //   writableFinished still false, and the request is counted as 499.
  //   onResponse never runs for those (Fastify runs it on the response's
  //   'finish'), so before this, a 503 sent after the client's own timeout
  //   was in no metric at all. Not Fastify's onRequestAbort hook: its docs
  //   (5.12.8, Hooks.md) call abort detection "not completely reliable", and
  //   it keys on req.aborted, while 'close' + writableFinished is how Node
  //   itself reports a response that never completed.
  onModuleInit(): void {
    const fastify = this.adapterHost.httpAdapter.getInstance<FastifyInstance>();
    fastify.addHook('onRequest', async (req, reply) => {
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) this.observe(req, reply, CLIENT_CLOSED);
      });
    });
    fastify.addHook('onResponse', async (req, reply) => this.observe(req, reply));
  }

  private readonly counted = new WeakSet<FastifyRequest>();

  private observe(req: FastifyRequest, reply: FastifyReply, statusOverride?: number): void {
    // Whichever ending is seen first counts; never both.
    if (this.counted.has(req)) return;
    this.counted.add(req);
    const route = req.routeOptions.url ?? 'unmatched';
    const status = statusOverride ?? reply.statusCode;
    this.httpDuration.observe(
      { method: req.method, route, status_code: String(status) },
      reply.elapsedTime / 1000,
    );
    if (req.method === 'POST' && route === '/transfers') {
      this.transfers.inc({
        outcome: status === CLIENT_CLOSED ? 'client_closed' : (TRANSFER_OUTCOME[status] ?? `http_${status}`),
        replayed: reply.getHeader('idempotent-replayed') === 'true' ? 'true' : 'false',
      });
    }
  }

  async serve(port: number): Promise<void> {
    this.server = await serveMetrics(this.registry, port);
  }

  async onApplicationShutdown(): Promise<void> {
    await closeServer(this.server);
  }
}

@Global()
@Module({ providers: [ApiMetrics], exports: [ApiMetrics] })
export class MetricsModule {}
