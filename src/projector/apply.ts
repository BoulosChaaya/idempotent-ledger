import type pg from 'pg';
import { z } from 'zod';

// The projector's whole decision, isolated from Kafka so it can be tested
// against Postgres with any sequence of events (outbox-design.md §5).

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

async function bump(tx: pg.ClientBase, name: string): Promise<void> {
  await tx.query(`UPDATE projector_counters SET value = value + 1 WHERE name = $1`, [name]);
}

// Apply one event in ONE transaction: decide, write and count together.
// The caller commits the Kafka offset only after this returns (F11): a crash
// in between means redelivery, which the seq check turns into a no-op.
export async function applyEvent(client: pg.ClientBase, e: EntryPosted): Promise<ApplyOutcome> {
  await client.query('BEGIN');
  try {
    // Make sure the account's row exists, then lock it. Two projector
    // instances (two consumer-group members) handling the same account would
    // serialize here; normally Kafka gives one account to one consumer anyway.
    await client.query(`INSERT INTO projected_accounts (account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [e.account_id]);
    const { rows } = await client.query<{ last_seq: string; balance: string }>(
      `SELECT last_seq::text, balance::text FROM projected_accounts WHERE account_id = $1 FOR UPDATE`,
      [e.account_id],
    );
    const last = BigInt(rows[0]!.last_seq);
    const seq = BigInt(e.account_seq);

    let outcome: ApplyOutcome;
    if (seq <= last) {
      // Already applied: a relay republished it (F8, F14) or Kafka redelivered it (F11).
      outcome = 'duplicate';
    } else if (seq > last + 1n) {
      // Something earlier hasn't arrived yet. Applying this now would put the
      // balance through states the ledger never had. Skip it: the owner of its
      // partition republishes it after the missing one (outbox-design.md §6).
      outcome = 'early';
    } else {
      const newBalance = BigInt(rows[0]!.balance) + BigInt(e.amount);
      await client.query(
        `INSERT INTO applied_events (event_id, account_id, account_seq, amount) VALUES ($1, $2, $3, $4)`,
        [e.event_id, e.account_id, e.account_seq, e.amount],
      );
      await client.query(
        `UPDATE projected_accounts SET last_seq = $2, balance = $3, updated_at = now() WHERE account_id = $1`,
        [e.account_id, e.account_seq, newBalance.toString()],
      );
      // The event says what the ledger's balance was after this entry. If
      // ours differs, the projection has diverged. That can't happen with a
      // gapless, in-order stream, so count it loudly; audit A7 shows which account.
      if (newBalance.toString() !== e.balance_after) await bump(client, 'balance_mismatch');
      outcome = 'applied';
    }
    await bump(client, outcome);
    await client.query('COMMIT');
    return outcome;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

export async function recordReject(
  client: pg.ClientBase,
  r: { partition: number; offset: string; raw: string; reason: string },
): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(
      `INSERT INTO projector_rejects (kafka_partition, kafka_offset, raw, reason) VALUES ($1, $2, $3, $4)`,
      [r.partition, r.offset, r.raw.slice(0, 10_000), r.reason.slice(0, 1_000)],
    );
    await bump(client, 'rejected');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}
