/**
 * Turns due monitor schedules into queued check jobs. Safe to run on several nodes at once:
 * due rows are locked with SKIP LOCKED and each (monitor, slot) is enqueued at most once.
 */
import type { Db } from '../database/db.js';
import { Logger } from '../common/logger.js';

export class Scheduler {
  private readonly log = new Logger('scheduler');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(
    private readonly db: Db,
    private readonly intervalMs: number,
    private readonly also: () => Promise<unknown> = async () => undefined,
  ) {}

  start() {
    if (this.timer) return;
    const loop = async () => {
      try {
        const n = await this.tick();
        if (n) this.log.info('enqueued checks', { count: n });
        await this.also();
      } catch (err) {
        this.log.error('scheduler tick failed', { err: (err as Error).message });
      }
      if (this.timer) this.timer = setTimeout(next, this.intervalMs);
    };
    const next = () => void (this.running = loop());
    this.timer = setTimeout(next, 0);
  }

  /** Waits for a tick in progress, so the database can be closed afterwards. */
  async stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  /** Enqueue checks for all due monitors and advance their schedules. Returns the number enqueued. */
  async tick(limit = 500): Promise<number> {
    return this.db.tx(async (q) => {
      const due = await q.query<{ monitor_id: string; slot: string }>(
        `SELECT s.monitor_id, floor(extract(epoch FROM s.next_check_at))::bigint::text AS slot
         FROM monitor_schedules s JOIN monitors m ON m.id = s.monitor_id
         WHERE s.next_check_at <= now() AND m.status = 'active' AND m.deleted_at IS NULL
         ORDER BY s.next_check_at LIMIT $1
         FOR UPDATE OF s SKIP LOCKED`,
        [limit],
      );
      if (!due.length) return 0;
      let enqueued = 0;
      for (const d of due) {
        const rows = await q.query(
          `INSERT INTO jobs (id, queue, payload, idempotency_key, max_attempts)
           VALUES (gen_random_uuid(), 'check', $1, $2, 3) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
          [JSON.stringify({ monitorId: d.monitor_id, slot: d.slot }), `check:${d.monitor_id}:${d.slot}`],
        );
        enqueued += rows.length;
        // Small deterministic jitter (0–59s) spreads monitors that share an interval.
        await q.query(
          `UPDATE monitor_schedules SET next_check_at = now() + (interval_minutes || ' minutes')::interval + ((('x' || substr(md5(monitor_id::text), 1, 4))::bit(16)::int % 60) || ' seconds')::interval,
             updated_at = now() WHERE monitor_id = $1`,
          [d.monitor_id],
        );
      }
      return enqueued;
    });
  }
}
