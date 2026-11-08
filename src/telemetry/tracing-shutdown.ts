import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { shutdownTracing } from './tracing.js';

// Flushes buffered spans when Nest shuts down (SIGTERM via enableShutdownHooks),
// after the other shutdown hooks. Nest re-raises the signal once hooks finish,
// so a process-level 'beforeExit' handler would never run.
@Injectable()
export class TracingShutdown implements OnApplicationShutdown {
  onApplicationShutdown(): Promise<void> {
    return shutdownTracing();
  }
}
