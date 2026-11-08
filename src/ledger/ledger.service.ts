import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Pool, PoolClient } from 'pg';
import { chaos } from '../chaos/flags.js';
import { PG_POOL } from '../db/db.module.js';
import { withTransaction } from '../db/transaction.js';
import { LedgerError } from './errors.js';
import { claimKey, fingerprint, type StoredResponse, storeResponse } from './idempotency.js';
import { currentTraceParent } from '../telemetry/propagation.js';

// No-op unless tracing is on (src/telemetry/tracing.ts).
const tracer = trace.getTracer('idempotent-ledger');

export interface Account {
  id: string;
  kind: 'customer' | 'system';
  balance: string; // BIGINT cents as a decimal string (decision 0001)
  created_at: Date; // pg parses timestamptz to Date; JSON sends ISO 8601
}

export interface Transfer {
  id: string;
  from_account_id: string;
  to_account_id: string;
  amount: string;
  created_at: Date;
}

export interface AccountView {
  id: string;
  kind: 'customer' | 'system';
  balance: string; // ledger (source of truth)
  entry_seq: string;
  projected_balance: string | null; // the projector's view, null if not seen yet
  projected_seq: string | null;
  created_at: Date;
}

export interface TransferCommand {
  idempotencyKey: string;
  fromAccountId: bigint;
  toAccountId: bigint;
  amount: bigint;
}

// What POST /transfers answers. `replayed` is true when the response came
// from the idempotency record rather than from doing the work now.
export interface TransferOutcome extends StoredResponse {
  replayed: boolean;
}

interface LockedAccount {
  id: string;
  kind: 'customer' | 'system';
  balance: string;
}

@Injectable()
export class LedgerService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async createAccount(kind: 'customer' | 'system'): Promise<Account> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<Account>(
        `INSERT INTO accounts (kind) VALUES ($1)
         RETURNING id::text, kind, balance::text, created_at`,
        [kind],
      );
      return rows[0]!;
    });
  }

  async getAccount(id: bigint): Promise<Account> {
    // Through withTransaction too, so "DB unreachable" is a 503 everywhere.
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<Account>(
        `SELECT id::text, kind, balance::text, created_at FROM accounts WHERE id = $1`,
        [id.toString()],
      );
      const account = rows[0];
      if (!account) throw new LedgerError('account_not_found', `account ${id} not found`);
      return account;
    });
  }

  // Newest accounts with their ledger balance next to the projection's view
  // of it (Phase 5e dashboard). Both come from one snapshot, so a difference
  // means projection lag, never a torn read. LEFT JOIN: an account the
  // projector hasn't seen yet shows null.
  async listAccounts(limit: number): Promise<AccountView[]> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<AccountView>(
        `SELECT a.id::text, a.kind, a.balance::text, a.entry_seq::text,
                p.balance::text AS projected_balance, p.last_seq::text AS projected_seq,
                a.created_at
         FROM accounts a LEFT JOIN projected_accounts p ON p.account_id = a.id
         ORDER BY a.id DESC LIMIT $1`,
        [limit],
      );
      return rows;
    });
  }

  // Newest transfers, by the index on (created_at, id) (migration 0007).
  async listTransfers(limit: number): Promise<Transfer[]> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<Transfer>(
        `SELECT id, from_account::text AS from_account_id, to_account::text AS to_account_id,
                amount::text, created_at
         FROM transfers ORDER BY created_at DESC, id DESC LIMIT $1`,
        [limit],
      );
      return rows;
    });
  }

  // The full write path in ONE transaction (design.md §4):
  //   1 claim the idempotency key (or replay / 422)
  //   2 lock both accounts in ID order
  //   3 check funds
  //   4 transfer + balances/seqs + two entries
  //   5 two outbox events + NOTIFY
  //   6 store the response against the key
  //
  // Business outcomes (201, 404, 409) are STORED, so a retry with the same key
  // gets the same answer even if balances have changed since. Malformed input
  // (400) and transient failures (503) store nothing and throw.
  async transfer(cmd: TransferCommand): Promise<TransferOutcome> {
    if (cmd.amount <= 0n) throw new LedgerError('validation_failed', 'amount must be positive');
    if (cmd.fromAccountId === cmd.toAccountId) {
      throw new LedgerError('validation_failed', 'from and to accounts must differ');
    }

    const print = fingerprint('POST /transfers', {
      from_account_id: cmd.fromAccountId,
      to_account_id: cmd.toAccountId,
      amount: cmd.amount,
    });

    // One span for the whole write path; the pg instrumentation nests each
    // query under it, and step 5 stores its context in the outbox rows, so
    // the relay and projector continue THIS trace (decision 0013). Amounts,
    // account ids and the idempotency key stay out of span attributes.
    return tracer.startActiveSpan('ledger.transfer', async (span) => {
      try {
        const outcome = await withTransaction(this.pool, async (tx) => {
          // Step 1
          const claim = await claimKey(tx, cmd.idempotencyKey, print);
          if (claim.kind === 'replay') return { ...claim.response, replayed: true };

          // Steps 2–5
          const response = await applyTransfer(tx, cmd);

          // Step 6
          await storeResponse(tx, cmd.idempotencyKey, response);
          return { ...response, replayed: false };
        });
        span.setAttributes({ 'ledger.transfer.status': outcome.status, 'ledger.transfer.replayed': outcome.replayed });
        return outcome;
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
        throw err;
      } finally {
        span.end();
      }
    });
  }
}

// Steps 2–5. Returns the response to store; throws only for transient failures.
async function applyTransfer(tx: PoolClient, cmd: TransferCommand): Promise<StoredResponse> {
  // Step 2: lock both rows, sorted by ID, never from→to, so A→B and B→A
  // take the locks in the same order and can't deadlock (F1, I7, decision 0004).
  const locked = await lockAccountsInIdOrder(tx, [cmd.fromAccountId, cmd.toAccountId]);
  const from = locked.get(cmd.fromAccountId.toString());
  const to = locked.get(cmd.toAccountId.toString());
  const missing = !from ? cmd.fromAccountId : !to ? cmd.toAccountId : undefined;
  if (missing !== undefined || !from || !to) {
    return {
      status: 404,
      body: { error: 'account_not_found', message: `account ${missing} not found` },
    };
  }

  // Step 3: funds check under the row lock, so a concurrent debit can't slip
  // in between the check and the update (F2). The CHECK constraint on
  // accounts is the backstop if this is ever wrong.
  if (from.kind === 'customer' && BigInt(from.balance) < cmd.amount) {
    return {
      status: 409,
      body: { error: 'insufficient_funds', message: `account ${from.id} has insufficient funds` },
    };
  }

  // Step 4: the transfer row, then both balance updates. Each update also
  // bumps that account's entry_seq and returns the new values, so each entry
  // gets its gapless per-account number (outbox-design.md §2). The row locks
  // from step 2 are still held, so no other transfer can take a number in between.
  const amount = cmd.amount.toString();
  const { rows } = await tx.query<Transfer>(
    `INSERT INTO transfers (idempotency_key, from_account, to_account, amount)
     VALUES ($1, $2, $3, $4)
     RETURNING id, from_account::text AS from_account_id, to_account::text AS to_account_id,
               amount::text, created_at`,
    [cmd.idempotencyKey, from.id, to.id, amount],
  );
  const transfer = rows[0]!;

  const debit = await postToAccount(tx, from.id, `-${amount}`);
  const credit = await postToAccount(tx, to.id, amount);

  await tx.query(
    `INSERT INTO entries (transfer_id, account_id, amount, account_seq)
     VALUES ($1, $2, $3::bigint, $4), ($1, $5, $6::bigint, $7)`,
    [transfer.id, from.id, debit.amount, debit.seq, to.id, credit.amount, credit.seq],
  );

  // Step 5: one outbox event per entry, keyed by account (outbox-design.md §2).
  // Same transaction, so an event exists if and only if its entry does.
  await insertEvents(tx, transfer, [debit, credit]);

  // Stored as JSON text (migration 0002), so created_at becomes the same ISO
  // string and key order a fresh response serializes to: replays are
  // byte-identical on the wire.
  return { status: 201, body: transfer };
}

interface Posting {
  accountId: string;
  amount: string; // signed cents
  seq: string; // this entry's account_seq
  balanceAfter: string;
}

async function postToAccount(tx: PoolClient, accountId: string, signedAmount: string): Promise<Posting> {
  const { rows } = await tx.query<{ seq: string; balance: string }>(
    `UPDATE accounts SET balance = balance + $2::bigint, entry_seq = entry_seq + 1
     WHERE id = $1 RETURNING entry_seq::text AS seq, balance::text`,
    [accountId, signedAmount],
  );
  const row = rows[0]!;
  return { accountId, amount: signedAmount, seq: row.seq, balanceAfter: row.balance };
}

// The event schema the relays publish and the projector consumes
// (outbox-design.md §2). All numbers are decimal strings (decision 0001).
export interface EntryPostedEvent {
  event_id: string;
  event_type: 'entry.posted';
  transfer_id: string;
  account_id: string;
  account_seq: string;
  amount: string;
  balance_after: string;
  created_at: string;
}

async function insertEvents(tx: PoolClient, transfer: Transfer, postings: Posting[]): Promise<void> {
  // The active trace context (the ledger.transfer span), or null when tracing
  // is off. The relay continues the trace from it (decision 0013).
  const traceParent = currentTraceParent();
  for (const p of postings) {
    const event: EntryPostedEvent = {
      event_id: randomUUID(),
      event_type: 'entry.posted',
      transfer_id: transfer.id,
      account_id: p.accountId,
      account_seq: p.seq,
      amount: p.amount,
      balance_after: p.balanceAfter,
      created_at: transfer.created_at.toISOString(),
    };
    await tx.query(
      `INSERT INTO outbox (event_id, aggregate_id, event_type, payload, trace_parent) VALUES ($1, $2, $3, $4, $5)`,
      [event.event_id, event.account_id, event.event_type, JSON.stringify(event), traceParent],
    );
  }
  // Wakes the relays. Postgres delivers NOTIFY only when this transaction
  // commits, and never if it rolls back, so relays are never woken for events
  // that don't exist. Polling catches any missed notification (F10).
  await tx.query(`NOTIFY outbox`);
}

// One SELECT ... FOR UPDATE per row, in ascending ID order. Separate statements
// make the order explicit rather than a planner detail (decision 0004).
async function lockAccountsInIdOrder(tx: PoolClient, ids: bigint[]): Promise<Map<string, LockedAccount>> {
  // chaos.unsortedLocks (F1 scenario only) keeps from→to order to show the deadlock.
  const sorted = chaos.unsortedLocks ? ids : [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const locked = new Map<string, LockedAccount>();
  for (const id of sorted) {
    const { rows } = await tx.query<LockedAccount>(
      `SELECT id::text, kind, balance::text FROM accounts WHERE id = $1 FOR UPDATE`,
      [id.toString()],
    );
    if (rows[0]) locked.set(rows[0].id, rows[0]);
  }
  return locked;
}
