import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { DbModule } from './db/db.module.js';
import { HealthController } from './health/health.controller.js';
import { HttpErrorFilter } from './http-error.filter.js';
import { LedgerController } from './ledger/ledger.controller.js';
import { LedgerService } from './ledger/ledger.service.js';
import { MetricsModule } from './metrics/api-metrics.js';
import { TracingShutdown } from './telemetry/tracing-shutdown.js';

@Module({
  imports: [DbModule, MetricsModule],
  controllers: [HealthController, LedgerController],
  providers: [LedgerService, TracingShutdown, { provide: APP_FILTER, useClass: HttpErrorFilter }],
})
export class AppModule {}
