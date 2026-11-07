import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { PG_POOL } from '../db/db.module.js';
import { withTransaction } from '../db/transaction.js';
import { LedgerError } from './errors.js';
import { claimKey, fingerprint, type StoredResponse, storeResponse } from './idempotency.js';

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

  // The full write path in ONE transaction (design.md §4):
  //   1 claim the idempotency key (or replay / 422)
  //   2 lock both accounts in ID order
  //   3 check funds
  //   4 transfer + two entries + balances
  //   6 store the response against the key
  // Step 5 (outbox row) arrives in Phase 3.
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

    return withTransaction(this.pool, async (tx) => {
      // Step 1
      const claim = await claimKey(tx, cmd.idempotencyKey, print);
      if (claim.kind === 'replay') return { ...claim.response, replayed: true };

      // Steps 2–4
      const response = await applyTransfer(tx, cmd);

      // Step 6
      await storeResponse(tx, cmd.idempotencyKey, response);
      return { ...response, replayed: false };
    });
  }
}

// Steps 2–4. Returns the response to store; throws only for transient failures.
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

  // Step 4
  const amount = cmd.amount.toString();
  const { rows } = await tx.query<Transfer>(
    `INSERT INTO transfers (idempotency_key, from_account, to_account, amount)
     VALUES ($1, $2, $3, $4)
     RETURNING id, from_account::text AS from_account_id, to_account::text AS to_account_id,
               amount::text, created_at`,
    [cmd.idempotencyKey, from.id, to.id, amount],
  );
  const transfer = rows[0]!;

  await tx.query(
    `INSERT INTO entries (transfer_id, account_id, amount) VALUES ($1, $2, -$4::bigint), ($1, $3, $4::bigint)`,
    [transfer.id, from.id, to.id, amount],
  );
  await tx.query(`UPDATE accounts SET balance = balance - $2::bigint WHERE id = $1`, [from.id, amount]);
  await tx.query(`UPDATE accounts SET balance = balance + $2::bigint WHERE id = $1`, [to.id, amount]);

  // Stored as JSON text (migration 0002), so created_at becomes the same ISO
  // string and key order a fresh response serializes to: replays are
  // byte-identical on the wire.
  return { status: 201, body: transfer };
}

// One SELECT ... FOR UPDATE per row, in ascending ID order. Separate statements
// make the order explicit rather than a planner detail (decision 0004).
async function lockAccountsInIdOrder(tx: PoolClient, ids: bigint[]): Promise<Map<string, LockedAccount>> {
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
