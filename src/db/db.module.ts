import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { DB_SESSION_TIMEOUTS } from './session-timeouts.js';
import { loadConfig } from '../config.js';

// Injection token for the shared pool. A symbol avoids string collisions.
export const PG_POOL = Symbol('PG_POOL');

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      useFactory: (): Pool => {
        const config = loadConfig();
        return new Pool({
          connectionString: config.databaseUrl,
          // Bounded pool: design.md F12. When all connections are busy,
          // a request waits at most connectionTimeoutMillis, then fails fast
          // instead of hanging (it becomes a 503 once transfers exist).
          max: config.dbPoolMax,
          connectionTimeoutMillis: config.dbPoolAcquireTimeoutMs,
          idleTimeoutMillis: 30_000,
          // Statement and lock-wait limits (session-timeouts.ts says why).
          ...DB_SESSION_TIMEOUTS,
          application_name: 'ledger-api',
        });
      },
    },
  ],
  exports: [PG_POOL],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // Close connections on SIGTERM so Postgres doesn't see aborted clients
  // on every `docker compose down`.
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
