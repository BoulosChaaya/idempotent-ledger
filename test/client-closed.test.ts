// Fix 8 (game day 2, round 5): a request whose client hung up before the
// answer was sent must still show in the API's metrics, as status 499, and
// be counted once. Before this, the API counted requests only when a response
// finished sending, so a 503 sent after the client's own timeout vanished.
// Needs a real socket (app.inject has none to close), so the app listens.

import 'reflect-metadata';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { ApiMetrics } from '../src/metrics/api-metrics.js';
import { newKey, testPool } from './helpers.js';

let app: NestFastifyApplication;
let base: string;
let other: pg.Pool; // the session holding the lock

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  other = testPool(1);
});

afterAll(async () => {
  await other.end();
  await app.close();
});

async function postJson(path: string, body: object, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as { id: string } };
}

// Sends the request, then closes the connection after `abortAfterMs`, the way
// a client with a short timeout does.
function postAndHangUp(path: string, body: object, headers: Record<string, string>, abortAfterMs: number): Promise<void> {
  return new Promise((resolve) => {
    const req = request(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } });
    req.on('error', () => resolve()); // expected: we destroy it
    req.end(JSON.stringify(body));
    setTimeout(() => {
      req.destroy();
      resolve();
    }, abortAfterMs);
  });
}

async function metricValue(name: string, labels: Record<string, string>): Promise<number> {
  const text = await app.get(ApiMetrics).registry.metrics();
  const want = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  const line = text.split('\n').find((l) => l.startsWith(`${name}{`) && want.every((w) => l.includes(w)));
  return line ? Number(line.split(' ').pop()) : 0;
}

describe('requests whose client hung up first', () => {
  it('are counted once, as 499 and outcome client_closed, not lost', async () => {
    const source = Number((await postJson('/accounts', { kind: 'system' })).json.id);
    const to = Number((await postJson('/accounts', { kind: 'customer' })).json.id);
    const route = { route: '/transfers', method: 'POST' };
    const closed0 = await metricValue('http_request_duration_seconds_count', { ...route, status_code: '499' });
    const shed0 = await metricValue('http_request_duration_seconds_count', { ...route, status_code: '503' });
    const outcome0 = await metricValue('ledger_transfer_requests_total', { outcome: 'client_closed' });

    // The destination row is locked, so the transfer waits (up to the 1 s
    // lock timeout); the client gives up after 200 ms.
    const holder = await other.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [to]);
      await postAndHangUp('/transfers', { from_account_id: source, to_account_id: to, amount: 5 }, { 'idempotency-key': newKey() }, 200);
      // Let the server finish its side (lock timeout → its 503 has nowhere to go).
      await new Promise((r) => setTimeout(r, 1_500));
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }

    expect(await metricValue('http_request_duration_seconds_count', { ...route, status_code: '499' })).toBe(closed0 + 1);
    expect(await metricValue('ledger_transfer_requests_total', { outcome: 'client_closed' })).toBe(outcome0 + 1);
    // Counted once: not also as the 503 nobody received.
    expect(await metricValue('http_request_duration_seconds_count', { ...route, status_code: '503' })).toBe(shed0);
  }, 20_000);

  it("doesn't count a normal request twice", async () => {
    const before = await metricValue('http_request_duration_seconds_count', { route: '/accounts', method: 'POST', status_code: '201' });
    await postJson('/accounts', { kind: 'customer' });
    await new Promise((r) => setTimeout(r, 100));
    expect(await metricValue('http_request_duration_seconds_count', { route: '/accounts', method: 'POST', status_code: '201' })).toBe(before + 1);
    expect(await metricValue('http_request_duration_seconds_count', { route: '/accounts', method: 'POST', status_code: '499' })).toBe(0);
  });
});
