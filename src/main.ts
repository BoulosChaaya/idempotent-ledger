// First: starts tracing (when configured) before http and pg are loaded.
import './telemetry/tracing.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';
import { announceChaos } from './chaos/flags.js';
import { loadConfig } from './config.js';
import { ApiMetrics } from './metrics/api-metrics.js';
import { nameHttpSpansByRoute } from './telemetry/http-route.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  announceChaos('api');
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    // bodyLimit: transfers are tiny JSON; reject anything large early.
    new FastifyAdapter({ bodyLimit: 16 * 1024 }),
  );
  nameHttpSpansByRoute(app.getHttpAdapter().getInstance());
  // Runs onApplicationShutdown hooks (closes the pg pool and the metrics
  // server) on SIGTERM/SIGINT.
  app.enableShutdownHooks();
  // 0.0.0.0 inside the container; Compose publishes it only on 127.0.0.1.
  await app.listen(config.port, '0.0.0.0');
  // Metrics on a second port that Compose does NOT publish (observability-design.md §3).
  await app.get(ApiMetrics).serve(config.metricsPort);
}

void bootstrap();
