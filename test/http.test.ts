// The HTTP contract: status codes, error shape, headers. Uses Fastify's
// in-process inject(), so no port is opened, but the full Nest pipeline runs
// (controller, validation, error filter) against real Postgres.

import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module.js';
import { newKey } from './helpers.js';

let app: NestFastifyApplication;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ bodyLimit: 16 * 1024 }));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app.close();
});

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: 'POST', url, payload: body as object, headers });
  return { status: res.statusCode, body: res.json() as Record<string, unknown>, headers: res.headers };
}

async function account(kind: 'customer' | 'system'): Promise<number> {
  const res = await post('/accounts', { kind });
  expect(res.status).toBe(201);
  return Number(res.body.id);
}

describe('HTTP API', () => {
  it('POST /transfers → 201 with amounts as strings', async () => {
    const source = await account('system');
    const to = await account('customer');
    const res = await post(
      '/transfers',
      { from_account_id: source, to_account_id: to, amount: 250 },
      { 'idempotency-key': newKey() },
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ from_account_id: String(source), to_account_id: String(to), amount: '250' });

    const acc = await app.inject({ method: 'GET', url: `/accounts/${to}` });
    expect(acc.json()).toMatchObject({ id: String(to), balance: '250' });
  });

  it('missing Idempotency-Key → 400', async () => {
    const res = await post('/transfers', { from_account_id: 1, to_account_id: 2, amount: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
  });

  it('fractional amount or unknown field → 400 listing both problems', async () => {
    const res = await post(
      '/transfers',
      { from_account_id: 1, to_account_id: 2, amount: 1.5, note: 'x' },
      { 'idempotency-key': newKey() },
    );
    expect(res.status).toBe(400);
    expect((res.body.details as unknown[]).length).toBe(2);
  });

  it('insufficient funds → 409', async () => {
    const from = await account('customer');
    const to = await account('customer');
    const res = await post(
      '/transfers',
      { from_account_id: from, to_account_id: to, amount: 1 },
      { 'idempotency-key': newKey() },
    );
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('insufficient_funds');
  });

  it('retry with the same key → same status and body, Idempotent-Replayed header', async () => {
    const source = await account('system');
    const to = await account('customer');
    const headers = { 'idempotency-key': newKey() };
    const body = { from_account_id: source, to_account_id: to, amount: 75 };

    const first = await app.inject({ method: 'POST', url: '/transfers', payload: body, headers });
    // Same fields, different key order: still the same request.
    const retry = await app.inject({
      method: 'POST',
      url: '/transfers',
      payload: { amount: 75, to_account_id: to, from_account_id: source },
      headers,
    });

    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(retry.statusCode).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toBe(first.body); // byte-identical
  });

  it('same key, different amount → 422', async () => {
    const source = await account('system');
    const to = await account('customer');
    const headers = { 'idempotency-key': newKey() };
    await post('/transfers', { from_account_id: source, to_account_id: to, amount: 1 }, headers);
    const res = await post('/transfers', { from_account_id: source, to_account_id: to, amount: 2 }, headers);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('idempotency_key_reused');
  });

  it('unknown account → 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/accounts/9000000000' });
    expect(res.statusCode).toBe(404);
  });
});
