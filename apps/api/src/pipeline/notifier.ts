/**
 * Notification dispatch and delivery tracking.
 *
 * One notification per detected change (dedupe_key = change id), with one delivery row per channel:
 *  - in_app:  delivered immediately (the dashboard reads it).
 *  - browser: pending until the extension pulls it; respects quiet hours via not_before.
 *  - email:   sent by the "email" queue with retries; skipped when email is not configured.
 * Critical changes bypass quiet hours.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../database/db.js';
import { enqueue, RetryableError, type Job } from './queue.js';
import { recordActivity } from '../common/activity.js';
import { Logger } from '../common/logger.js';
import { renderEmail } from './mailer.js';
import { queueWebhook } from './webhooks.js';

const LEVELS = ['informational', 'low', 'medium', 'high', 'critical'] as const;
const rank = (l: string) => Math.max(0, LEVELS.indexOf(l as (typeof LEVELS)[number]));

export const EMAIL_SENDER = Symbol('EMAIL_SENDER');

export interface EmailSender {
  readonly enabled: boolean;
  send(msg: { to: string; subject: string; text: string; html: string }): Promise<void>;
}

export interface Prefs {
  in_app: boolean;
  browser: boolean;
  email: boolean;
  min_level: string;
  quiet_start_hour: number | null;
  quiet_end_hour: number | null;
  timezone: string;
  digest: 'off' | 'daily' | 'weekly';
  digest_hour: number;
  digest_weekday: number;
}

export const DEFAULT_PREFS: Prefs = { in_app: true, browser: true, email: false, min_level: 'low', quiet_start_hour: null, quiet_end_hour: null, timezone: 'UTC', digest: 'off', digest_hour: 8, digest_weekday: 1 };

export function localHour(date: Date, timezone: string): number {
  try {
    return Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: timezone }).format(date)) % 24;
  } catch {
    return date.getUTCHours();
  }
}

export function inQuietHours(hour: number, start: number | null, end: number | null): boolean {
  if (start === null || end === null || start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/** Earliest time at or after `now` that is outside quiet hours. Steps of 15 minutes: some time zones are offset by 30 or 45. */
export function quietHoursRelease(now: Date, prefs: Pick<Prefs, 'quiet_start_hour' | 'quiet_end_hour' | 'timezone'>): Date {
  if (!inQuietHours(localHour(now, prefs.timezone), prefs.quiet_start_hour, prefs.quiet_end_hour)) return now;
  const t = new Date(now);
  t.setUTCMinutes(Math.floor(t.getUTCMinutes() / 15) * 15, 0, 0);
  for (let i = 0; i < 25 * 4; i++) {
    t.setUTCMinutes(t.getUTCMinutes() + 15);
    if (!inQuietHours(localHour(t, prefs.timezone), prefs.quiet_start_hour, prefs.quiet_end_hour)) return t;
  }
  return now;
}

export class NotificationDispatcher {
  private readonly log = new Logger('notify');

  constructor(
    private readonly db: Db,
    private readonly email: EmailSender,
    private readonly webOrigin: string,
  ) {}

  async notifyChanges(userId: string, monitorId: string, monitorMinLevel: string, changeIds: string[]): Promise<string[]> {
    const prefsRows = await this.db.query<Prefs>(`SELECT * FROM notification_preferences WHERE user_id = $1`, [userId]);
    const prefs = prefsRows[0] ?? DEFAULT_PREFS;
    const [user] = await this.db.query<{ verified: boolean }>(`SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1`, [userId]);
    const hooks = await this.db.query<{ id: string; min_level: string }>(`SELECT id, min_level FROM webhooks WHERE user_id = $1 AND enabled`, [userId]);
    const emailBlocked = !prefs.email ? 'Disabled in preferences' : !this.email.enabled ? 'Email is not configured on this server' : !user?.verified ? 'Confirm your email address first' : null;
    const threshold = Math.max(rank(monitorMinLevel), rank(prefs.min_level));
    const changes = await this.db.query<{ id: string; importance_level: string; importance_score: number; summary: string; name: string }>(
      `SELECT c.id, c.importance_level, c.importance_score, e.summary, m.name
       FROM detected_changes c JOIN monitors m ON m.id = c.monitor_id LEFT JOIN change_explanations e ON e.change_id = c.id
       WHERE c.id = ANY($1::uuid[]) AND c.user_id = $2 ORDER BY c.importance_score DESC`,
      [changeIds, userId],
    );
    const created: string[] = [];
    const now = new Date();
    for (const c of changes) {
      if (rank(c.importance_level) < threshold) continue;
      const id = randomUUID();
      const title = `${c.name}: ${labelFor(c.importance_level)} change`;
      const body = c.summary ?? 'A change was detected.';
      const inserted = await this.db.tx(async (q) => {
        const rows = await q.query<{ id: string }>(
          `INSERT INTO notifications (id, user_id, monitor_id, change_id, dedupe_key, title, body, importance_level)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
          [id, userId, monitorId, c.id, `change:${c.id}`, title.slice(0, 200), body.slice(0, 1000), c.importance_level],
        );
        if (!rows[0]) return false;
        const release = c.importance_level === 'critical' ? now : quietHoursRelease(now, prefs);
        const deliveries: Array<[string, string, string | null, Date]> = [
          ['in_app', prefs.in_app ? 'sent' : 'skipped', prefs.in_app ? null : 'Disabled in preferences', now],
          ['browser', prefs.browser ? 'pending' : 'skipped', prefs.browser ? null : 'Disabled in preferences', release],
          ['email', emailBlocked ? 'skipped' : 'pending', emailBlocked, release],
        ];
        for (const [channel, status, reason, notBefore] of deliveries) {
          const deliveryId = randomUUID();
          await q.query(
            `INSERT INTO notification_deliveries (id, notification_id, channel, status, last_error, not_before, delivered_at, attempts)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [deliveryId, id, channel, status, reason, notBefore.toISOString(), status === 'sent' ? now.toISOString() : null, status === 'sent' ? 1 : 0],
          );
          if (channel === 'email' && status === 'pending') {
            await enqueue(q, 'email', { deliveryId }, { idempotencyKey: `email:${deliveryId}`, runAt: notBefore, maxAttempts: 5 });
          }
        }
        for (const w of hooks) if (rank(c.importance_level) >= rank(w.min_level)) await queueWebhook(q, w.id, 'change.detected', c.id);
        return true;
      });
      if (inserted) {
        created.push(id);
        await recordActivity(this.db, { userId, monitorId, kind: 'notification.delivered', message: `Alert created: ${title}`, data: { notificationId: id, changeId: c.id } });
      }
    }
    return created;
  }

  /** Queue handler for the "email" queue. */
  handleEmail = async (job: Job): Promise<void> => {
    const deliveryId = String(job.payload.deliveryId);
    const rows = await this.db.query<{ status: string; title: string; body: string; change_id: string | null; email: string; user_id: string; monitor_id: string | null }>(
      `SELECT d.status, n.title, n.body, n.change_id, u.email, u.id AS user_id, n.monitor_id
       FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id JOIN users u ON u.id = n.user_id
       WHERE d.id = $1 AND u.deleted_at IS NULL`,
      [deliveryId],
    );
    const row = rows[0];
    if (!row || row.status !== 'pending') return; // already sent, skipped or deleted – idempotent
    const link = row.change_id ? `${this.webOrigin}/app/changes/${row.change_id}` : `${this.webOrigin}/app/notifications`;
    try {
      await this.email.send({
        to: row.email,
        subject: row.title,
        ...renderEmail({ heading: row.title, paragraphs: [row.body], button: { label: 'Open in PULSE', url: link }, footer: 'You can change or turn off email alerts in your PULSE settings.' }),
      });
      await this.db.query(`UPDATE notification_deliveries SET status = 'sent', attempts = attempts + 1, delivered_at = now(), last_error = NULL, updated_at = now() WHERE id = $1`, [deliveryId]);
    } catch (err) {
      const final = job.attempts >= job.max_attempts;
      const msg = (err as Error).message.slice(0, 300);
      await this.db.query(`UPDATE notification_deliveries SET status = $2, attempts = attempts + 1, last_error = $3, updated_at = now() WHERE id = $1`, [deliveryId, final ? 'failed' : 'pending', msg]);
      if (final) {
        await recordActivity(this.db, { userId: row.user_id, monitorId: row.monitor_id, kind: 'notification.failed', message: `Email delivery failed: ${msg}` });
        return;
      }
      this.log.warn('email delivery failed, retrying', { deliveryId, attempt: job.attempts });
      throw new RetryableError(msg);
    }
  };
}

function labelFor(level: string) {
  return level === 'informational' ? 'minor' : level;
}
