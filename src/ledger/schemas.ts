import { z } from 'zod';

// Validation at the edge with zod (prebuilt, typed, no decorators needed).
// IDs and amounts arrive as JSON integers and are checked to be safe
// integers, so nothing is silently rounded before it becomes a BigInt.

const accountId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const createTransferBody = z
  .object({
    from_account_id: accountId,
    to_account_id: accountId,
    // Cents. Upper bound keeps the sum of any two balances well inside BIGINT.
    amount: z.number().int().positive().max(1_000_000_000_000),
  })
  .strict() // unknown fields are rejected, not ignored
  .refine((b) => b.from_account_id !== b.to_account_id, {
    message: 'from_account_id and to_account_id must differ',
    path: ['to_account_id'],
  });

export type CreateTransferBody = z.infer<typeof createTransferBody>;

export const createAccountBody = z
  .object({
    kind: z.enum(['customer', 'system']),
  })
  .strict();

export const accountIdParam = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

// RFC-style idempotency keys: 1–255 visible ASCII characters.
// Clients usually send a UUID.
export const idempotencyKeyHeader = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[\x21-\x7E]+$/, 'must be visible ASCII with no spaces');

// List endpoints (Phase 5e, read-only): ?limit=1..100, default 20. Bounded so
// a caller can't ask for the whole table in one response.
export const listQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
