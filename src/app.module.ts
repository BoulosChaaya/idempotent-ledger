import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { DbModule } from './db/db.module.js';
import { HealthController } from './health/health.controller.js';
import { HttpErrorFilter } from './http-error.filter.js';
import { LedgerController } from './ledger/ledger.controller.js';
import { LedgerService } from './ledger/ledger.service.js';

@Module({
  imports: [DbModule],
  controllers: [HealthController, LedgerController],
  providers: [LedgerService, { provide: APP_FILTER, useClass: HttpErrorFilter }],
})
export class AppModule {}
