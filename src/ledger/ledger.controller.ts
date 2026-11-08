import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { z } from 'zod';
import { LedgerError } from './errors.js';
import { type Account, type AccountView, LedgerService, type Transfer } from './ledger.service.js';
import { accountIdParam, createAccountBody, createTransferBody, idempotencyKeyHeader, listQuery } from './schemas.js';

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

  // Read-only lists for the operator dashboard (Phase 5e). Same trust level
  // as GET /accounts/:id: an internal API, published on 127.0.0.1 only.
  @Get('accounts')
  listAccounts(@Query() query: unknown): Promise<AccountView[]> {
    return this.ledger.listAccounts(parse(listQuery, query, 'query').limit);
  }

  @Get('transfers')
  listTransfers(@Query() query: unknown): Promise<Transfer[]> {
    return this.ledger.listTransfers(parse(listQuery, query, 'query').limit);
  }

  @Get('accounts/:id')
  getAccount(@Param('id') id: string): Promise<Account> {
    return this.ledger.getAccount(BigInt(parse(accountIdParam, id, 'account id')));
  }

  // Status comes from the outcome (201, 404 or 409, original or replayed),
  // so it's set on the reply rather than with a fixed @HttpCode.
  @Post('transfers')
  async createTransfer(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<unknown> {
    const idempotencyKey = parse(idempotencyKeyHeader, key, 'Idempotency-Key header');
    const b = parse(createTransferBody, body, 'body');
    const outcome = await this.ledger.transfer({
      idempotencyKey,
      fromAccountId: BigInt(b.from_account_id),
      toAccountId: BigInt(b.to_account_id),
      amount: BigInt(b.amount),
    });
    void reply.status(outcome.status);
    // Same convention as Stripe: tells the client this answer is a replay.
    if (outcome.replayed) void reply.header('Idempotent-Replayed', 'true');
    return outcome.body;
  }
}
