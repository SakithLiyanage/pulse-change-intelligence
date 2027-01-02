/**
 * Removes what nothing needs any more, once an hour: finished jobs, expired sessions and email links, old security
 * records, monitors their owner deleted, and snapshots that neither a change nor a monitor refers to. Changes, their
 * snapshots, checks and activity are the user's history and are kept. The privacy policy states these periods.
 */
import type { Db } from '../database/db.js';
import { Logger } from '../common/logger.js';
import type { BlobStore } from './blob-store.js';

const EVERY_MS = 60 * 60_000;
export const KEEP_DAYS = 30;
export const ACTIVITY_LOG_DAYS = 365;
const BATCH = 500;

export class Housekeeping {
  private readonly log = new Logger('housekeeping');
  private next = 0;

  constructor(
    private readonly db: Db,
    private readonly blobs: BlobStore,
  ) {}

  async tick(now = Date.now()): Promise<void> {
    if (now < this.next) return;
    this.next = now + EVERY_MS;
    await this.run();
  }

  async run(): Promise<void> {
    const old = `now() - make_interval(days => ${KEEP_DAYS})`;
    await this.db.query(`DELETE FROM jobs WHERE status IN ('succeeded','failed','cancelled') AND finished_at < ${old}`);
    await this.db.query(`DELETE FROM sessions WHERE expires_at < ${old} OR revoked_at < ${old}`);
    await this.db.query(`DELETE FROM auth_tokens WHERE expires_at < ${old}`);
    await this.db.query(`DELETE FROM audit_logs WHERE created_at < now() - make_interval(days => ${ACTIVITY_LOG_DAYS})`);
    const deleted = await this.db.query<{ id: string }>(`SELECT id FROM monitors WHERE deleted_at < ${old} LIMIT ${BATCH}`);
    for (const { id } of deleted) {
      // Files first: if this stops halfway, the row is still there to try again.
      await this.blobs.deletePrefix(`monitors/${id}`);
      await this.db.query(`DELETE FROM monitors WHERE id = $1`, [id]);
    }
    const gone = await this.db.query<{ storage_key: string }>(
      `DELETE FROM monitor_snapshots WHERE id IN (
         SELECT s.id FROM monitor_snapshots s JOIN monitors m ON m.id = s.monitor_id
         WHERE s.captured_at < ${old} AND m.current_snapshot_id IS DISTINCT FROM s.id
           AND NOT EXISTS (SELECT 1 FROM detected_changes c WHERE c.previous_snapshot_id = s.id OR c.current_snapshot_id = s.id)
         LIMIT ${BATCH}) RETURNING storage_key`,
    );
    for (const key of new Set(gone.map((g) => g.storage_key))) {
      // Identical pages share a file.
      if (!(await this.db.query(`SELECT 1 FROM monitor_snapshots WHERE storage_key = $1 LIMIT 1`, [key])).length) await this.blobs.deletePrefix(key);
    }
    if (gone.length) this.log.info('removed unused snapshots', { count: gone.length });
  }
}
