// The API's Prometheus metrics, through the real Nest + Fastify pipeline
// (in-process inject, like http.test.ts). Checks what each outcome is counted
// as, and that route labels are templates, not raw URLs (cardinality).

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module.js';
import { ApiMetrics } from '../src/metrics/api-metrics.js';
import { newKey } from './helpers.js';

let app: NestFastifyApplication;
let metrics: ApiMetrics;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ bodyLimit: 16 * 1024 }));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  metrics = app.get(ApiMetrics);
});

afterAll(async () => {
  await app.close();
});

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<number> {
  const res = await app.inject({ method: 'POST', url, payload: body as object, headers });
  return res.statusCode;
}

async function account(kind: 'customer' | 'system'): Promise<number> {
  const res = await app.inject({ method: 'POST', url: '/accounts', payload: { kind } });
  return Number(res.json<{ id: string }>().id);
}

// Value of one series in the Prometheus text output, or undefined.
async function value(name: string, labels: Record<string, string>): Promise<number | undefined> {
  const text = await metrics.registry.metrics();
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${name}{`)) continue;
    if (Object.entries(labels).every(([k, v]) => line.includes(`${k}="${v}"`))) {
      return Number(line.slice(line.lastIndexOf(' ') + 1));
    }
  }
  return undefined;
}

describe('API metrics', () => {
  it('counts each transfer outcome, and replays separately', async () => {
    const source = await account('system');
    const a = await account('customer');
    const key = newKey();
    const body = { from_account_id: source, to_account_id: a, amount: 100 };

    expect(await post('/transfers', body, { 'idempotency-key': key })).toBe(201);
    expect(await post('/transfers', body, { 'idempotency-key': key })).toBe(201); // replay
    expect(await post('/transfers', { ...body, amount: 101 }, { 'idempotency-key': key })).toBe(422);
    expect(await post('/transfers', { from_account_id: a, to_account_id: source, amount: 10_000 }, { 'idempotency-key': newKey() })).toBe(409);
    expect(await post('/transfers', { ...body, amount: -1 }, { 'idempotency-key': newKey() })).toBe(400);

    const series = 'ledger_transfer_requests_total';
    expect(await value(series, { outcome: 'created', replayed: 'false', service: 'api' })).toBe(1);
    expect(await value(series, { outcome: 'created', replayed: 'true' })).toBe(1);
    expect(await value(series, { outcome: 'idempotency_key_reused', replayed: 'false' })).toBe(1);
    expect(await value(series, { outcome: 'insufficient_funds', replayed: 'false' })).toBe(1);
    expect(await value(series, { outcome: 'validation_failed', replayed: 'false' })).toBe(1);
  });

  it('labels latency by route template, never by raw URL', async () => {
    const a = await account('customer');
    await app.inject({ method: 'GET', url: `/accounts/${a}` });
    await app.inject({ method: 'GET', url: '/no-such-route' });

    const text = await metrics.registry.metrics();
    expect(text).toContain('route="/accounts/:id"');
    expect(text).not.toContain(`route="/accounts/${a}"`);
    expect(text).toContain('route="unmatched"');
    expect(text).not.toContain('no-such-route');
    expect(await value('http_request_duration_seconds_count', { route: '/accounts/:id', method: 'GET', status_code: '200' })).toBe(1);
  });

  it('reports the DB pool, including its limit', async () => {
    expect(await value('db_pool_connections', { state: 'waiting' })).toBe(0);
    expect(await value('db_pool_max', {})).toBeGreaterThan(0);
  });
});
