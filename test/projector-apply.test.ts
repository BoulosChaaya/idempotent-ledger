// The projector's rule against real Postgres, with hand-built event sequences
// (outbox-design.md §5, §6; F8, F11, F14). No Kafka needed: this is the logic
// that makes duplicates and reordering harmless.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { applyBatch, applyEvent, type EntryPosted, recordReject } from '../src/projector/apply.js';

const projectorUrl = process.env.PROJECTOR_DATABASE_URL;
if (!projectorUrl) throw new Error('PROJECTOR_DATABASE_URL must point at the ledger DB as ledger_projector');

let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({ connectionString: projectorUrl });
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

// A fake account id far above anything the ledger creates, unique per test.
const fakeAccount = (): string => String(9_000_000_000_000 + Math.floor(Math.random() * 1_000_000_000));

// Events e1..en for one account, each moving `amounts[i]`, with correct balance_after.
function history(account: string, amounts: number[]): EntryPosted[] {
  let balance = 0;
  return amounts.map((amount, i) => {
    balance += amount;
    return {
      event_id: randomUUID(),
      event_type: 'entry.posted',
      transfer_id: randomUUID(),
      account_id: account,
      account_seq: String(i + 1),
      amount: String(amount),
      balance_after: String(balance),
      created_at: new Date().toISOString(),
    };
  });
}

async function projection(account: string): Promise<{ last_seq: string; balance: string } | undefined> {
  const { rows } = await client.query<{ last_seq: string; balance: string }>(
    `SELECT last_seq::text, balance::text FROM projected_accounts WHERE account_id = $1`,
    [account],
  );
  return rows[0];
}

async function counters(): Promise<Record<string, number>> {
  const { rows } = await client.query<{ name: string; value: string }>(`SELECT name, value::text FROM projector_counters`);
  return Object.fromEntries(rows.map((r) => [r.name, Number(r.value)]));
}

describe('applyEvent', () => {
  it('in order → every event applied, balance and last_seq follow', async () => {
    const a = fakeAccount();
    const [e1, e2, e3] = history(a, [100, -30, 5]) as [EntryPosted, EntryPosted, EntryPosted];
    expect(await applyEvent(client, e1)).toBe('applied');
    expect(await applyEvent(client, e2)).toBe('applied');
    expect(await applyEvent(client, e3)).toBe('applied');
    expect(await projection(a)).toEqual({ last_seq: '3', balance: '75' });
  });

  it('F11: a redelivered event is a duplicate and changes nothing', async () => {
    const a = fakeAccount();
    const [e1, e2] = history(a, [100, -30]) as [EntryPosted, EntryPosted];
    await applyEvent(client, e1);
    await applyEvent(client, e2);
    expect(await applyEvent(client, e2)).toBe('duplicate');
    expect(await applyEvent(client, e1)).toBe('duplicate');
    expect(await projection(a)).toEqual({ last_seq: '2', balance: '70' });
  });

  it('an early event is skipped, then applied once it arrives in order', async () => {
    const a = fakeAccount();
    const [e1, e2, e3] = history(a, [10, 20, 30]) as [EntryPosted, EntryPosted, EntryPosted];
    await applyEvent(client, e1);
    expect(await applyEvent(client, e3)).toBe('early');
    expect(await projection(a)).toEqual({ last_seq: '1', balance: '10' }); // never passed through 10+30
    expect(await applyEvent(client, e2)).toBe('applied');
    expect(await applyEvent(client, e3)).toBe('applied'); // the owner's republish
    expect(await projection(a)).toEqual({ last_seq: '3', balance: '60' });
  });

  it('F14: the split-brain log from outbox-design.md §6 projects exactly once, in order', async () => {
    const a = fakeAccount();
    const [e1, e2, e3] = history(a, [1, 2, 4]) as [EntryPosted, EntryPosted, EntryPosted];
    const before = await counters();

    // Relay A: e1 e2, then a late e3 after it lost the partition.
    // Relay B (new owner): e1 e2 e3. Interleaved in the log:
    const log = [e1, e2, e1, e3, e2, e3];
    for (const e of log) await applyEvent(client, e);

    expect(await projection(a)).toEqual({ last_seq: '3', balance: '7' });
    const after = await counters();
    expect(after.applied! - before.applied!).toBe(3);
    expect(after.duplicate! - before.duplicate!).toBe(3); // e1, e2, e3 again
    const { rows } = await client.query(`SELECT 1 FROM applied_events WHERE account_id = $1`, [a]);
    expect(rows).toHaveLength(3);
  });

  it('F14: the late-zombie log (e3 before e2) also projects exactly, and a naive "any newer seq" rule would lose e2', async () => {
    const a = fakeAccount();
    const [e1, e2, e3] = history(a, [1, 2, 4]) as [EntryPosted, EntryPosted, EntryPosted];
    const before = await counters();

    // outbox-design.md §6, second line: the zombie's late e3 lands before the
    // new owner's e2; the owner then republishes e3.
    const log = [e1, e3, e2, e3];
    const outcomes = [];
    for (const e of log) outcomes.push(await applyEvent(client, e));

    expect(outcomes).toEqual(['applied', 'early', 'applied', 'applied']);
    expect(await projection(a)).toEqual({ last_seq: '3', balance: '7' });
    const after = await counters();
    expect(after.early! - before.early!).toBe(1);
  });

  it('a wrong balance_after is applied by amount but counted as balance_mismatch', async () => {
    const a = fakeAccount();
    const [e1] = history(a, [50]) as [EntryPosted];
    const before = await counters();
    await applyEvent(client, { ...e1, balance_after: '999' });
    expect((await counters()).balance_mismatch! - before.balance_mismatch!).toBe(1);
    expect(await projection(a)).toEqual({ last_seq: '1', balance: '50' });
  });

  it('a malformed message is recorded as a reject, with its Kafka coordinates', async () => {
    const before = await counters();
    await recordReject(client, { partition: 3, offset: '41', raw: '{"nope":true}', reason: 'test' });
    expect((await counters()).rejected! - before.rejected!).toBe(1);
  });
});

describe('applyBatch (one transaction per Kafka batch)', () => {
  it('the late-zombie log inside ONE batch gives the same result as one by one', async () => {
    const a = fakeAccount();
    const [e1, e2, e3] = history(a, [1, 2, 4]) as [EntryPosted, EntryPosted, EntryPosted];
    const { outcomes } = await applyBatch(client, [e1, e3, e2, e3].map((event) => ({ event })));
    expect(outcomes).toEqual(['applied', 'early', 'applied', 'applied']);
    expect(await projection(a)).toEqual({ last_seq: '3', balance: '7' });
  });

  it('several accounts interleaved in one batch, each applied in its own order', async () => {
    const a = fakeAccount();
    const b = fakeAccount();
    const ha = history(a, [10, 20, 30]);
    const hb = history(b, [5, -1]);
    const interleaved = [ha[0]!, hb[0]!, ha[1]!, hb[1]!, ha[2]!];
    const { counts } = await applyBatch(client, interleaved.map((event) => ({ event })));
    expect(counts.applied).toBe(5);
    expect(await projection(a)).toEqual({ last_seq: '3', balance: '60' });
    expect(await projection(b)).toEqual({ last_seq: '2', balance: '4' });
  });

  it('F11: a whole batch redelivered (offset never committed) is all duplicates', async () => {
    const a = fakeAccount();
    const items = history(a, [1, 1, 1, 1]).map((event) => ({ event }));
    await applyBatch(client, items);
    const again = await applyBatch(client, items);
    expect(again.counts).toMatchObject({ applied: 0, duplicate: 4 });
    expect(await projection(a)).toEqual({ last_seq: '4', balance: '4' });
  });

  it('rejects and events mixed in one batch: events applied, rejects kept, all in one commit', async () => {
    const a = fakeAccount();
    const [e1, e2] = history(a, [3, 4]) as [EntryPosted, EntryPosted];
    const before = await counters();
    const { counts } = await applyBatch(client, [
      { event: e1 },
      { reject: { partition: 1, offset: '7', raw: 'garbage', reason: 'not JSON' } },
      { event: e2 },
    ]);
    expect(counts).toMatchObject({ applied: 2, rejected: 1 });
    expect((await counters()).rejected! - before.rejected!).toBe(1);
    expect(await projection(a)).toEqual({ last_seq: '2', balance: '7' });
  });

  it('concurrent batches on different accounts (3 Kafka partitions at once): no deadlock, counters exact', async () => {
    const before = await counters();
    const accounts = Array.from({ length: 6 }, fakeAccount);
    const clients = await Promise.all(
      accounts.map(async () => {
        const c = new pg.Client({ connectionString: projectorUrl });
        await c.connect();
        return c;
      }),
    );
    try {
      // Each client applies 5 batches of 10 for its own account, all at once.
      await Promise.all(
        accounts.map(async (a, i) => {
          const h = history(a, Array.from({ length: 50 }, () => 1));
          for (let b = 0; b < 5; b++) await applyBatch(clients[i]!, h.slice(b * 10, b * 10 + 10).map((event) => ({ event })));
        }),
      );
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    for (const a of accounts) expect(await projection(a)).toEqual({ last_seq: '50', balance: '50' });
    expect((await counters()).applied! - before.applied!).toBe(300);
  });
});

describe('ledger_projector role', () => {
  it('cannot read any ledger table (it knows only what events told it)', async () => {
    for (const table of ['accounts', 'transfers', 'entries', 'idempotency_keys', 'outbox']) {
      const code = await client.query(`SELECT 1 FROM ${table} LIMIT 1`).then(
        () => undefined,
        (e: { code?: string }) => e.code,
      );
      expect(code, table).toBe('42501');
    }
  });

  it('cannot rewrite applied history', async () => {
    const code = await client.query(`DELETE FROM applied_events WHERE false`).then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
    expect(code).toBe('42501');
  });
});
