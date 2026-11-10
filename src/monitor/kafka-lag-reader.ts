import { type ChildProcess, fork } from 'node:child_process';
import type { KafkaPartitionLag, WorkerReply, WorkerRequest } from './kafka-worker.js';

// The monitor's side of the Kafka child process (kafka-worker.ts says why it
// exists). A bulkhead: the child can crash, hang or be killed, and the monitor
// keeps serving every other metric. Each crash is counted, logged and
// followed by a new child after a backoff.
//
// A child that stays alive but stops working is replaced too (decision 0011):
// a read that times out kills it at once (a hung request means the child
// can't be trusted with the next one), and so do RECYCLE_AFTER failed reads
// in a row (its Kafka client may never recover on its own; a fresh child
// connects from scratch). Found by the game day smoke: after a Redpanda
// restart, one run's Kafka source stayed down for 300 s while everything
// else had recovered.

export interface KafkaLagReaderOptions {
  workerPath: string; // dist/monitor/kafka-worker.js, or the .ts file in tests
  env: NodeJS.ProcessEnv;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  recycleAfter?: number; // failed reads in a row before the child is replaced (default 3)
}

export class KafkaLagReader {
  restarts = 0; // children that exited unexpectedly (exported as a counter)
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (r: WorkerReply) => void; reject: (e: Error) => void }>();
  private failures = 0;
  private notBefore = 0; // no new child before this time (backoff after crashes)
  private closed = false;
  private failedReads = 0; // Kafka errors in a row from the current child
  private recycled: ChildProcess | null = null; // the child recycle() killed, if any
  private readonly recycleAfter: number;
  private readonly log: (event: string, fields?: Record<string, unknown>) => void;

  constructor(private readonly opts: KafkaLagReaderOptions) {
    this.log = opts.log ?? (() => undefined);
    this.recycleAfter = opts.recycleAfter ?? 3;
  }

  // Resolves with the lag, or rejects (child down, backing off, timed out,
  // or Kafka itself failed). Never throws synchronously.
  async read(timeoutMs: number): Promise<KafkaPartitionLag[]> {
    const child = this.ensureChild();
    if (!child) throw new Error('kafka worker restarting');
    const id = this.nextId++;
    const reply = await new Promise<WorkerReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`kafka worker timed out after ${timeoutMs} ms`));
        this.recycle(child, 'timeout');
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.send({ id, kind: 'lag' } satisfies WorkerRequest);
    });
    if (!reply.ok) {
      if (++this.failedReads >= this.recycleAfter) this.recycle(child, 'kafka_errors');
      throw new Error(reply.error);
    }
    this.failures = 0;
    this.failedReads = 0;
    return reply.lag;
  }

  // Kills a child that is alive but not working. Its exit handler counts it
  // and a new child starts 1 s later. That can't become a fork loop: it takes
  // a timed-out read or 3 failed ones to get here, and reads come once per
  // scrape.
  private recycle(child: ChildProcess, reason: 'timeout' | 'kafka_errors'): void {
    if (this.child !== child || child.exitCode !== null || child.signalCode !== null) return;
    this.log('kafka_worker_recycled', { reason, failedReads: this.failedReads });
    this.failedReads = 0;
    this.recycled = child;
    child.kill('SIGKILL');
  }

  // Test seam: asks the child to die by SIGSEGV (only obeyed when the env
  // passed to it allows it).
  crashChildForTest(): void {
    this.child?.send({ id: 0, kind: 'crash' } satisfies WorkerRequest);
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
  }

  private ensureChild(): ChildProcess | null {
    if (this.child) return this.child;
    if (this.closed || Date.now() < this.notBefore) return null;
    const child = fork(this.opts.workerPath, [], {
      env: this.opts.env,
      // Not the parent's flags (a test runner's loaders, inspector ports).
      execArgv: [],
      // stdio inherited: the child's errors land in the monitor's logs.
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', (r: WorkerReply) => {
      const p = this.pending.get(r.id);
      if (!p) return; // a reply after its timeout
      this.pending.delete(r.id);
      p.resolve(r);
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      for (const [id, p] of this.pending) {
        this.pending.delete(id);
        p.reject(new Error(`kafka worker exited (${signal ?? `code ${code}`})`));
      }
      if (this.closed) return;
      this.restarts++;
      let wait: number;
      if (this.recycled === child) {
        // Killed by recycle(): at most one per scrape already (a timed-out read,
        // or 3 failed ones), so no growing backoff. Otherwise, after a long
        // Kafka outage, the source would stay down for up to 30 s after the
        // broker was back.
        this.recycled = null;
        wait = 1_000;
      } else {
        this.failures++;
        // 1 s, 2 s, 4 s … capped at 30 s: a child that crashes on every request
        // can't turn into a fork loop.
        wait = Math.min(30_000, 1_000 * 2 ** (this.failures - 1));
      }
      this.notBefore = Date.now() + wait;
      this.log('kafka_worker_exited', { code, signal, restartInMs: wait });
    });
    child.on('error', (err) => this.log('kafka_worker_error', { error: err.message }));
    this.child = child;
    return child;
  }
}
