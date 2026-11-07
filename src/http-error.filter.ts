import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { LedgerError, type LedgerErrorCode } from './ledger/errors.js';

const STATUS: Record<LedgerErrorCode, number> = {
  validation_failed: 400,
  account_not_found: 404,
  insufficient_funds: 409,
  duplicate_idempotency_key: 409,
  retryable: 503,
};

// One place turns errors into HTTP responses:
// - LedgerError → its status, with a stable machine-readable `error` code
// - Nest HttpException → passed through
// - anything else → 500 with a generic body; the real error goes to logs only,
//   so SQL, stack traces and connection strings never reach clients.
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpErrorFilter');

  catch(err: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();

    if (err instanceof LedgerError) {
      const status = STATUS[err.code];
      // 503 tells the client "nothing happened, retry later with the same key".
      if (status === 503) void reply.header('Retry-After', '1');
      void reply.status(status).send({ error: err.code, message: err.message, details: err.details });
      return;
    }

    if (err instanceof HttpException) {
      void reply.status(err.getStatus()).send(err.getResponse());
      return;
    }

    this.logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    void reply.status(500).send({ error: 'internal_error', message: 'internal error' });
  }
}
