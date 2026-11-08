// GET /accounts and GET /transfers: the read-only lists the dashboard uses
// (Phase 5e). Through the full Nest + Fastify pipeline, against real Postgres.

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

async function get(url: string) {
  const res = await app.inject({ method: 'GET', url });
  return { status: res.statusCode, body: res.json() as unknown };
}

async function account(kind: 'customer' | 'system'): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/accounts', payload: { kind } });
  return res.json<{ id: string }>().id;
}

describe('GET /accounts', () => {
  it('lists the newest accounts first, with the projection beside the ledger', async () => {
    const older = await account('system');
    const newer = await account('customer');
    const res = await get('/accounts?limit=2');
    expect(res.status).toBe(200);
    const rows = res.body as Record<string, unknown>[];
    expect(rows.map((r) => r.id)).toEqual([newer, older]);
    // No projector runs during tests: the projection hasn't seen these yet.
    expect(rows[0]).toMatchObject({ kind: 'customer', balance: '0', entry_seq: '0', projected_balance: null, projected_seq: null });
  });
});

describe('GET /transfers', () => {
  it('lists the newest transfer first', async () => {
    const from = await account('system');
    const to = await account('customer');
    const created = await app.inject({
      method: 'POST',
      url: '/transfers',
      headers: { 'idempotency-key': newKey() },
      payload: { from_account_id: Number(from), to_account_id: Number(to), amount: 42 },
    });
    expect(created.statusCode).toBe(201);
    const res = await get('/transfers?limit=1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      expect.objectContaining({ id: created.json<{ id: string }>().id, from_account_id: from, to_account_id: to, amount: '42' }),
    ]);
  });

  it('defaults to 20 rows', async () => {
    const res = await get('/transfers');
    expect(res.status).toBe(200);
    expect((res.body as unknown[]).length).toBeLessThanOrEqual(20);
  });
});

describe('list limits', () => {
  it.each(['/accounts?limit=0', '/accounts?limit=101', '/transfers?limit=abc', '/transfers?limit=5&offset=0'])(
    '%s → 400 (bounded, no unknown parameters)',
    async (url) => {
      const res = await get(url);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: 'validation_failed' });
    },
  );
});
