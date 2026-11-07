// The relay role can do its job (read outbox, mark sent, manage membership)
// and nothing more (outbox-design.md §9). Least privilege is tested, not assumed.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const relayUrl = process.env.RELAY_DATABASE_URL;
if (!relayUrl) throw new Error('RELAY_DATABASE_URL must point at the ledger DB as ledger_relay');

let relay: pg.Client;

beforeAll(async () => {
  relay = new pg.Client({ connectionString: relayUrl });
  await relay.connect();
});

afterAll(async () => {
  await relay.end();
});

async function sqlState(sql: string, params: unknown[] = []): Promise<string | undefined> {
  try {
    await relay.query(sql, params);
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

async function inRolledBackTx(fn: () => Promise<void>): Promise<void> {
  await relay.query('BEGIN');
  try {
    await fn();
  } finally {
    await relay.query('ROLLBACK');
  }
}

describe('ledger_relay role', () => {
  it('has idle_session_timeout = 15s (F16)', async () => {
    const { rows } = await relay.query<{ idle_session_timeout: string }>(`SHOW idle_session_timeout`);
    expect(rows[0]!.idle_session_timeout).toBe('15s');
  });

  it('can read the outbox and set sent_at', async () => {
    await inRolledBackTx(async () => {
      expect(await sqlState(`SELECT id, payload, partition FROM outbox LIMIT 1`)).toBeUndefined();
      expect(await sqlState(`UPDATE outbox SET sent_at = now() WHERE false`)).toBeUndefined();
    });
  });

  it('cannot change an event payload (only sent_at is granted)', async () => {
    expect(await sqlState(`UPDATE outbox SET payload = '{}'::jsonb WHERE false`)).toBe('42501');
  });

  it('cannot insert or delete outbox rows', async () => {
    expect(await sqlState(`DELETE FROM outbox WHERE false`)).toBe('42501');
    expect(
      await sqlState(`INSERT INTO outbox (aggregate_id, event_type, payload) VALUES ('1', 'x', '{}'::jsonb)`),
    ).toBe('42501');
  });

  it('cannot read ledger tables', async () => {
    for (const table of ['accounts', 'transfers', 'entries', 'idempotency_keys']) {
      expect(await sqlState(`SELECT 1 FROM ${table} LIMIT 1`), table).toBe('42501');
    }
  });

  it('can manage relay_members', async () => {
    await inRolledBackTx(async () => {
      expect(
        await sqlState(
          `INSERT INTO relay_members (relay_id) VALUES ('test-relay')
           ON CONFLICT (relay_id) DO UPDATE SET heartbeat_at = now()`,
        ),
      ).toBeUndefined();
      expect(await sqlState(`DELETE FROM relay_members WHERE relay_id = 'test-relay'`)).toBeUndefined();
    });
  });

  it('can take and release a partition advisory lock', async () => {
    const take = await relay.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(424242, 0) AS ok`);
    expect(take.rows[0]!.ok).toBe(true);
    const release = await relay.query<{ ok: boolean }>(`SELECT pg_advisory_unlock(424242, 0) AS ok`);
    expect(release.rows[0]!.ok).toBe(true);
  });
});
