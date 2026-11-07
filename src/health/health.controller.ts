import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import type { Pool } from 'pg';
import { PG_POOL } from '../db/db.module.js';

@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // Readiness: the API is only useful if it can reach Postgres.
  // Returns 503 (not 500) so load balancers and clients know to retry.
  @Get()
  async check(): Promise<{ status: 'ok'; db: 'ok' }> {
    try {
      await this.pool.query('SELECT 1');
      return { status: 'ok', db: 'ok' };
    } catch {
      // Don't leak connection details in the response body.
      throw new ServiceUnavailableException({ status: 'error', db: 'unreachable' });
    }
  }
}
