import type pg from 'pg';
import { z } from 'zod';

// The projector's whole decision, isolated from Kafka so it can be tested
// against Postgres with any sequence of events (outbox-design.md §5).
//
// Events are applied in BATCHES: one transaction per batch, with a fixed
// number of statements whatever the batch size. The rule per event is
// unchanged: apply only account_seq = last_seq + 1, in the order given.

const digits = /^-?\d+$/;
export const entryPostedEvent = z.object({
  event_id: z.uuid(),
  event_type: z.literal('entry.posted'),
  transfer_id: z.uuid(),
  account_id: z.string().regex(/^\d+$/),
  account_seq: z.string().regex(/^[1-9]\d*$/),
  amount: z.string().regex(digits),
  balance_after: z.string().regex(digits),
  created_at: z.string(),
});
export type EntryPosted = z.infer<typeof entryPostedEvent>;

export type ApplyOutcome = 'applied' | 'duplicate' | 'early';

// One item of a batch: a parsed event, or a message that failed to parse
// (kept in projector_rejects with its Kafka coordinates).
export type BatchItem =
  | { event: EntryPosted }
  | { reject: { partition: number; offset: string; raw: string; reason: string } };

export interface BatchResult {
  outcomes: ApplyOutcome[]; // one per event, in input order (rejects excluded)
  counts: Record<ApplyOutcome | 'rejected' | 'balance_mismatch', number>;
}

// Apply a batch in ONE transaction. Items must be in Kafka log order: the
// caller passes one Kafka partition's batch, and an account's events all live
// in one Kafka partition (key = account id), so per-account order is kept.
//
// The caller commits the Kafka offset of the batch's last message only after
// this returns (F11). A crash in between redelivers the whole batch, and the
// seq rule turns every redelivered event into a counted duplicate.
export async function applyBatch(client: pg.ClientBase, items: BatchItem[]): Promise<BatchResult> {
  const events = items.flatMap((i) => ('event' in i ? [i.event] : []));
  const rejects = items.flatMap((i) => ('reject' in i ? [i.reject] : []));
  const counts = { applied: 0, duplicate: 0, early: 0, rejected: rejects.length, balance_mismatch: 0 };
  const outcomes: ApplyOutcome[] = [];

  await client.query('BEGIN');
  try {
    if (events.length > 0) {
      // 1. Make sure every account in the batch has a row, then lock them all
      //    in ascending id order. Concurrent batches come from different Kafka
      //    partitions, so they never share an account; the fixed order keeps
      //    it deadlock-free even if they ever did.
      const accountIds = [...new Set(events.map((e) => e.account_id))].sort((a, b) =>
        BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
      );
      await client.query(
        `INSERT INTO projected_accounts (account_id) SELECT unnest($1::bigint[]) ON CONFLICT DO NOTHING`,
        [accountIds],
      );
      const { rows } = await client.query<{ account_id: string; last_seq: string; balance: string }>(
        `SELECT account_id::text, last_seq::text, balance::text FROM projected_accounts
         WHERE account_id = ANY($1::bigint[]) ORDER BY account_id FOR UPDATE`,
        [accountIds],
      );
      const state = new Map(rows.map((r) => [r.account_id, { last: BigInt(r.last_seq), balance: BigInt(r.balance) }]));

      // 2. Decide every event in memory, in order: the same rule as before,
      //    with each account's state carried from one event to the next.
      const applied: EntryPosted[] = [];
      for (const e of events) {
        const s = state.get(e.account_id)!;
        const seq = BigInt(e.account_seq);
        let outcome: ApplyOutcome;
        if (seq <= s.last) {
          // Already applied: a relay republished it (F8, F14) or Kafka redelivered it (F11).
          outcome = 'duplicate';
        } else if (seq > s.last + 1n) {
          // Something earlier hasn't arrived yet. Applying this now would put the
          // balance through states the ledger never had. Skip it: the owner of its
          // partition republishes it after the missing one (outbox-design.md §6).
          outcome = 'early';
        } else {
          s.last = seq;
          s.balance += BigInt(e.amount);
          // The event says what the ledger's balance was after this entry. If
          // ours differs, the projection has diverged; audit A7 shows which account.
          if (s.balance.toString() !== e.balance_after) counts.balance_mismatch++;
          applied.push(e);
          outcome = 'applied';
        }
        counts[outcome]++;
        outcomes.push(outcome);
      }

      // 3. Write everything with a fixed number of statements (unnest arrays),
      //    however large the batch.
      if (applied.length > 0) {
        await client.query(
          `INSERT INTO applied_events (event_id, account_id, account_seq, amount)
           SELECT * FROM unnest($1::uuid[], $2::bigint[], $3::bigint[], $4::bigint[])`,
          [applied.map((e) => e.event_id), applied.map((e) => e.account_id), applied.map((e) => e.account_seq), applied.map((e) => e.amount)],
        );
        const touched = [...new Set(applied.map((e) => e.account_id))];
        await client.query(
          `UPDATE projected_accounts p SET last_seq = v.last_seq, balance = v.balance, updated_at = now()
           FROM unnest($1::bigint[], $2::bigint[], $3::bigint[]) AS v(account_id, last_seq, balance)
           WHERE p.account_id = v.account_id`,
          [touched, touched.map((a) => state.get(a)!.last.toString()), touched.map((a) => state.get(a)!.balance.toString())],
        );
      }
    }

    // 4. Malformed messages: kept, with their Kafka coordinates, not dropped.
    //    In a money system a malformed event is a bug to investigate.
    if (rejects.length > 0) {
      await client.query(
        `INSERT INTO projector_rejects (kafka_partition, kafka_offset, raw, reason)
         SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::text[])`,
        [rejects.map((r) => r.partition), rejects.map((r) => r.offset), rejects.map((r) => r.raw.slice(0, 10_000)), rejects.map((r) => r.reason.slice(0, 1_000))],
      );
    }

    // 5. Counters: once per batch (not per event), so concurrent batches don't
    //    queue on the same counter rows event after event. One statement per
    //    counter in sorted name order: every transaction locks these shared
    //    rows in the same order, so two batches can't deadlock on them.
    //    (A single UPDATE ... FROM unnest wouldn't guarantee lock order.)
    for (const name of (Object.keys(counts) as (keyof typeof counts)[]).sort()) {
      if (counts[name] > 0) {
        await client.query(`UPDATE projector_counters SET value = value + $2 WHERE name = $1`, [name, counts[name]]);
      }
    }

    await client.query('COMMIT');
    return { outcomes, counts };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

// One event: a batch of one. Same rule, same transaction guarantees.
export async function applyEvent(client: pg.ClientBase, e: EntryPosted): Promise<ApplyOutcome> {
  const { outcomes } = await applyBatch(client, [{ event: e }]);
  return outcomes[0]!;
}

export async function recordReject(
  client: pg.ClientBase,
  r: { partition: number; offset: string; raw: string; reason: string },
): Promise<void> {
  await applyBatch(client, [{ reject: r }]);
}
