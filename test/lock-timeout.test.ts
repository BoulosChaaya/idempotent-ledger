// Game day 2, round 5: a transaction left open holding an account's row lock.
// Proves the API's lock_timeout (src/db/session-timeouts.ts): a transfer that
// needs that row gives up after ~1 s with a retryable 503, writes nothing and
// returns its connection, instead of holding the connection for the full 5 s
// statement_timeout. A retry with the same key succeeds once the lock is gone.

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { DB_SESSION_TIMEOUTS } from '../src/db/session-timeouts.js';
import { newKey, testPool, transfersWithKey } from './helpers.js';

let app: NestFastifyApplication;
let other: pg.Pool; // the "someone else" holding the lock

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  other = testPool(1);
});

afterAll(async () => {
  await other.end();
  await app.close();
});

async function post(url: string, body: object, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url, payload: body, headers });
}

describe('lock_timeout: a forgotten transaction holding a row lock', () => {
  it('fails the transfer fast with a retryable 503, writes nothing, and the same key succeeds after', async () => {
    const source = Number((await post('/accounts', { kind: 'system' })).json<{ id: string }>().id);
    const to = Number((await post('/accounts', { kind: 'customer' })).json<{ id: string }>().id);
    const key = newKey();
    const body = { from_account_id: source, to_account_id: to, amount: 42 };

    // Another session locks the destination account and keeps its transaction open.
    const holder = await other.connect();
    let res;
    let waitedMs: number;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [to]);

      const t0 = performance.now();
      res = await post('/transfers', body, { 'idempotency-key': key });
      waitedMs = performance.now() - t0;
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }

    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBeDefined();
    // Gave up at the lock timeout, well before the statement timeout.
    expect(waitedMs).toBeGreaterThanOrEqual(DB_SESSION_TIMEOUTS.lock_timeout * 0.9);
    expect(waitedMs).toBeLessThan(DB_SESSION_TIMEOUTS.statement_timeout - 1_500);
    expect(await transfersWithKey(other, key)).toBe(0);

    // The lock is gone: the client's retry with the same key goes through, once.
    const retry = await post('/transfers', body, { 'idempotency-key': key });
    expect(retry.statusCode).toBe(201);
    expect(await transfersWithKey(other, key)).toBe(1);
  }, 20_000);
});
