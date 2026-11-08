// F12 handler, proven directly: when every pooled connection is busy for
// longer than the acquire timeout, the API answers a FAST 503 + Retry-After
// (nothing written), and a retry with the same key succeeds once a
// connection frees up. The chaos scenario shows it under load; this test pins
// the behaviour deterministically.

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Pool, PoolClient } from 'pg';
import { AppModule } from '../src/app.module.js';
import { PG_POOL } from '../src/db/db.module.js';
import { newKey } from './helpers.js';

// A pool of ONE connection with a 100 ms acquire timeout. The pool's config is
// read when the module compiles (in beforeAll), not at import, so setting it
// here is early enough. Each test file runs in its own worker, so this doesn't
// leak into other files.
process.env.DB_POOL_MAX = '1';
process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '100';

let app: NestFastifyApplication;
let pool: Pool;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  pool = app.get<Pool>(PG_POOL);
});

afterAll(async () => {
  await app.close();
});

async function post(url: string, body: object, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url, payload: body, headers });
}

describe('F12: pool exhausted', () => {
  it('busy pool → fast 503 + Retry-After, nothing stored; same key succeeds after', async () => {
    const source = Number((await post('/accounts', { kind: 'system' })).json<{ id: string }>().id);
    const to = Number((await post('/accounts', { kind: 'customer' })).json<{ id: string }>().id);
    const key = newKey();
    const body = { from_account_id: source, to_account_id: to, amount: 42 };

    // Take the only connection and keep it.
    const held: PoolClient = await pool.connect();
    let res;
    const t0 = performance.now();
    try {
      res = await post('/transfers', body, { 'idempotency-key': key });
    } finally {
      held.release();
    }
    const waitedMs = performance.now() - t0;

    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json()).toMatchObject({ error: 'retryable' });
    expect(waitedMs).toBeLessThan(1_000); // fails fast (~100 ms), doesn't hang

    // Connection free again: the SAME key now applies, exactly once.
    const retry = await post('/transfers', body, { 'idempotency-key': key });
    expect(retry.statusCode).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBeUndefined(); // the 503 stored nothing
    const acc = await app.inject({ method: 'GET', url: `/accounts/${to}` });
    expect(acc.json()).toMatchObject({ balance: '42' });
  });
});
