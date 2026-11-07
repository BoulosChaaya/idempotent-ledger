import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post } from '@nestjs/common';
import type { z } from 'zod';
import { LedgerError } from './errors.js';
import { type Account, LedgerService, type Transfer } from './ledger.service.js';
import { accountIdParam, createAccountBody, createTransferBody, idempotencyKeyHeader } from './schemas.js';

// Parse with zod, or throw a 400 that lists every problem at once.
function parse<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new LedgerError(
      'validation_failed',
      `invalid ${where}`,
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

@Controller()
export class LedgerController {
  // Explicit @Inject: works even where decorator metadata isn't emitted (Vitest).
  constructor(@Inject(LedgerService) private readonly ledger: LedgerService) {}

  // Internal API: in a real system only operators would create system
  // accounts. Fine here (synthetic money, no external callers).
  @Post('accounts')
  @HttpCode(201)
  createAccount(@Body() body: unknown): Promise<Account> {
    const { kind } = parse(createAccountBody, body, 'body');
    return this.ledger.createAccount(kind);
  }

  @Get('accounts/:id')
  getAccount(@Param('id') id: string): Promise<Account> {
    return this.ledger.getAccount(BigInt(parse(accountIdParam, id, 'account id')));
  }

  @Post('transfers')
  @HttpCode(201)
  createTransfer(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ): Promise<Transfer> {
    const idempotencyKey = parse(idempotencyKeyHeader, key, 'Idempotency-Key header');
    const b = parse(createTransferBody, body, 'body');
    return this.ledger.transfer({
      idempotencyKey,
      fromAccountId: BigInt(b.from_account_id),
      toAccountId: BigInt(b.to_account_id),
      amount: BigInt(b.amount),
    });
  }
}
