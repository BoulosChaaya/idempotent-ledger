import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { PG_POOL } from '../db/db.module.js';
import { withTransaction } from '../db/transaction.js';
import { LedgerError } from './errors.js';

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
  created_at: Date; // pg parses timestamptz to Date; JSON sends ISO 8601
}

export interface TransferCommand {
  idempotencyKey: string;
  fromAccountId: bigint;
  toAccountId: bigint;
  amount: bigint;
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

  // Double-entry transfer in ONE transaction (design.md §4).
  // Phase 1: steps 2–4. Idempotency records (steps 1, 6) arrive in Phase 2,
  // the outbox row (step 5) in Phase 3.
  async transfer(cmd: TransferCommand): Promise<Transfer> {
    if (cmd.amount <= 0n) throw new LedgerError('validation_failed', 'amount must be positive');
    if (cmd.fromAccountId === cmd.toAccountId) {
      throw new LedgerError('validation_failed', 'from and to accounts must differ');
    }

    return withTransaction(this.pool, async (tx) => {
      // Step 2: lock both rows. Order is sorted by ID, never from→to,
      // so A→B and B→A take the locks in the same order and can't deadlock (F1, I7).
      const locked = await lockAccountsInIdOrder(tx, [cmd.fromAccountId, cmd.toAccountId]);
      const from = locked.get(cmd.fromAccountId.toString());
      const to = locked.get(cmd.toAccountId.toString());
      if (!from) throw new LedgerError('account_not_found', `account ${cmd.fromAccountId} not found`);
      if (!to) throw new LedgerError('account_not_found', `account ${cmd.toAccountId} not found`);

      // Step 3: overdraft check. It reads the balance under the row lock, so a
      // concurrent debit can't slip in between the check and the update (F2).
      // The CHECK constraint on accounts is the backstop if this is ever wrong.
      if (from.kind === 'customer' && BigInt(from.balance) < cmd.amount) {
        throw new LedgerError('insufficient_funds', `account ${from.id} has insufficient funds`);
      }

      // Step 4: the transfer, two entries summing to zero, and the balance cache.
      const amount = cmd.amount.toString();
      let transfer: Transfer;
      try {
        const { rows } = await tx.query<Transfer>(
          `INSERT INTO transfers (idempotency_key, from_account, to_account, amount)
           VALUES ($1, $2, $3, $4)
           RETURNING id, from_account::text AS from_account_id, to_account::text AS to_account_id,
                     amount::text, created_at`,
          [cmd.idempotencyKey, from.id, to.id, amount],
        );
        transfer = rows[0]!;
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          // UNIQUE(idempotency_key). Phase 2 replaces this with "return the stored response".
          throw new LedgerError('duplicate_idempotency_key', 'idempotency key already used');
        }
        throw err;
      }

      await tx.query(
        `INSERT INTO entries (transfer_id, account_id, amount) VALUES ($1, $2, -$4::bigint), ($1, $3, $4::bigint)`,
        [transfer.id, from.id, to.id, amount],
      );
      await tx.query(`UPDATE accounts SET balance = balance - $2::bigint WHERE id = $1`, [from.id, amount]);
      await tx.query(`UPDATE accounts SET balance = balance + $2::bigint WHERE id = $1`, [to.id, amount]);

      return transfer;
    });
  }
}

// One SELECT ... FOR UPDATE per row, in ascending ID order. Separate statements
// make the order explicit and easy to read, rather than relying on how the
// planner orders "WHERE id IN (...) ORDER BY id FOR UPDATE".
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
