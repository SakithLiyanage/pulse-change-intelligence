/**
 * Durable PostgreSQL-backed job queue (see docs/adr/0002-postgres-job-queue.md).
 *
 * - Claiming uses FOR UPDATE SKIP LOCKED, so many workers can share a queue.
 * - Each claim takes a time-limited lease. If a worker dies, the lease expires and another worker
 *   reclaims the job (crash recovery); attempts are counted on every claim.
 * - Failures are retried with exponential backoff until max_attempts, whatever their cause: an unexpected error is
 *   often a lost connection.
 * - idempotency_key de-duplicates enqueues (e.g. one check per monitor per scheduled slot).
 * - Queued jobs can be cancelled; handlers re-check their subject's state before doing work.
 */
import { randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../database/db.js';
import { Logger } from '../common/logger.js';

export interface Job<P = Record<string, unknown>> {
  id: string;
  queue: string;
  payload: P;
  attempts: number;
  max_attempts: number;
}

export class RetryableError extends Error {
  constructor(
    message: string,
    readonly code = 'RETRYABLE',
  ) {
    super(message);
  }
}

export type JobHandler = (job: Job) => Promise<void>;

export interface QueueMetrics {
  claimed: number;
  succeeded: number;
  failed: number;
  retried: number;
  running: number;
}

export async function enqueue(
  q: Queryable,
  queue: string,
  payload: Record<string, unknown>,
  opts: { idempotencyKey?: string; runAt?: Date; maxAttempts?: number } = {},
): Promise<string | null> {
  const id = randomUUID();
  const rows = await q.query<{ id: string }>(
    `INSERT INTO jobs (id, queue, payload, idempotency_key, run_at, max_attempts)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [id, queue, JSON.stringify(payload), opts.idempotencyKey ?? null, (opts.runAt ?? new Date()).toISOString(), opts.maxAttempts ?? 3],
  );
  return rows[0]?.id ?? null;
}

/** Cancel queued (not yet running) jobs whose payload matches the given key/value. */
export async function cancelQueued(q: Queryable, queue: string, key: string, value: string): Promise<number> {
  const rows = await q.query(
    `UPDATE jobs SET status = 'cancelled', finished_at = now(), updated_at = now()
     WHERE queue = $1 AND status = 'queued' AND payload->>$2 = $3 RETURNING id`,
    [queue, key, value],
  );
  return rows.length;
}

export class Worker {
  private readonly log = new Logger('worker');
  private running = 0;
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;
  private idle: Array<() => void> = [];
  readonly metrics: QueueMetrics = { claimed: 0, succeeded: 0, failed: 0, retried: 0, running: 0 };
  readonly workerId = `w-${process.pid}-${randomUUID().slice(0, 8)}`;

  constructor(
    private readonly db: Db,
    private readonly queue: string,
    private readonly handler: JobHandler,
    private readonly opts: { concurrency: number; pollMs: number; leaseSeconds: number; timeoutMs: number },
  ) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.running > 0) await new Promise<void>((r) => this.idle.push(r));
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  /** Claim and run up to the free concurrency. Exposed for tests. */
  async tick(): Promise<number> {
    let claimedCount = 0;
    try {
      const free = this.opts.concurrency - this.running;
      if (free > 0) {
        await this.failExhausted();
        const jobs = await this.claim(free);
        claimedCount = jobs.length;
        for (const job of jobs) {
          this.run(job).catch((err: Error) => this.log.error('result not recorded; the job runs again when its lease ends', { queue: this.queue, jobId: job.id, err: err.message }));
        }
      }
    } catch (err) {
      this.log.error('claim failed', { queue: this.queue, err: (err as Error).message });
    }
    this.schedule(claimedCount > 0 ? 50 : this.opts.pollMs);
    return claimedCount;
  }

  /** Run claimed jobs to completion (tests / one-shot processing). */
  async drain(maxRounds = 50): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      await this.failExhausted();
      const jobs = await this.claim(this.opts.concurrency);
      if (!jobs.length) return;
      await Promise.all(jobs.map((j) => this.run(j)));
    }
  }

  private async claim(limit: number): Promise<Job[]> {
    const rows = await this.db.query<Job & { payload: unknown }>(
      `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_by = $1,
              lease_expires_at = now() + ($2 || ' seconds')::interval, updated_at = now()
       WHERE id IN (
         SELECT id FROM jobs
         WHERE queue = $3 AND attempts < max_attempts
           AND ((status = 'queued' AND run_at <= now()) OR (status = 'running' AND lease_expires_at < now()))
         ORDER BY run_at
         LIMIT $4
         FOR UPDATE SKIP LOCKED)
       RETURNING id, queue, payload, attempts, max_attempts`,
      [this.workerId, String(this.opts.leaseSeconds), this.queue, limit],
    );
    this.metrics.claimed += rows.length;
    return rows.map((r) => ({ ...r, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload }) as Job);
  }

  /** Jobs whose lease expired on their final attempt are marked failed instead of looping forever. */
  private async failExhausted() {
    await this.db.query(
      `UPDATE jobs SET status = 'failed', finished_at = now(), updated_at = now(),
              last_error = COALESCE(last_error, 'Worker lease expired on final attempt')
       WHERE queue = $1 AND status = 'running' AND lease_expires_at < now() AND attempts >= max_attempts`,
      [this.queue],
    );
  }

  private async run(job: Job) {
    this.running++;
    this.metrics.running = this.running;
    const started = Date.now();
    try {
      await withTimeout(this.handler(job), this.opts.timeoutMs, `Job timed out after ${this.opts.timeoutMs}ms`);
      await this.db.query(
        `UPDATE jobs SET status = 'succeeded', finished_at = now(), updated_at = now(), lease_expires_at = NULL WHERE id = $1 AND locked_by = $2`,
        [job.id, this.workerId],
      );
      this.metrics.succeeded++;
      this.log.debug('job succeeded', { queue: this.queue, jobId: job.id, ms: Date.now() - started });
    } catch (err) {
      const retry = job.attempts < job.max_attempts;
      const message = (err as Error).message?.slice(0, 1000) ?? String(err);
      if (retry) {
        const backoffSec = Math.min(3600, 30 * 2 ** (job.attempts - 1));
        await this.db.query(
          `UPDATE jobs SET status = 'queued', last_error = $2, run_at = now() + ($3 || ' seconds')::interval,
                  locked_by = NULL, lease_expires_at = NULL, updated_at = now() WHERE id = $1 AND locked_by = $4`,
          [job.id, message, String(backoffSec), this.workerId],
        );
        this.metrics.retried++;
        this.log.warn('job failed, will retry', { queue: this.queue, jobId: job.id, attempt: job.attempts, backoffSec, err: message });
      } else {
        await this.db.query(
          `UPDATE jobs SET status = 'failed', last_error = $2, finished_at = now(), updated_at = now(), lease_expires_at = NULL WHERE id = $1 AND locked_by = $3`,
          [job.id, message, this.workerId],
        );
        this.metrics.failed++;
        this.log.warn('job failed permanently', { queue: this.queue, jobId: job.id, attempt: job.attempts, err: message });
      }
    } finally {
      this.running--;
      this.metrics.running = this.running;
      if (this.running === 0) for (const r of this.idle.splice(0)) r();
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new RetryableError(message, 'TIMEOUT')), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}
