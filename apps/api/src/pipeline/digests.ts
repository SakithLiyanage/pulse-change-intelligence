/** Daily / weekly summaries: built from stored results, kept in the dashboard and optionally emailed. */
import { randomUUID } from 'node:crypto';
import type { DigestContent } from '@pulse/shared';
import { toJson, type Db } from '../database/db.js';
import { recordActivity } from '../common/activity.js';
import type { AiService } from './ai.js';
import { renderEmail } from './mailer.js';
import type { EmailSender } from './notifier.js';
import { enqueue, RetryableError, type Job } from './queue.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function localParts(now: Date, timeZone: string): { date: string; hour: number; weekday: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekday: DAYS.indexOf(p.weekday!) };
}

export class DigestService {
  constructor(
    private readonly db: Db,
    private readonly ai: AiService,
    private readonly email: EmailSender,
    private readonly webOrigin: string,
  ) {}

  /** Creates every scheduled summary that is due. Runs on each scheduler tick; (user, period) is unique. */
  async tick(now = new Date()): Promise<number> {
    const users = await this.db.query<{ user_id: string; digest: 'daily' | 'weekly'; digest_hour: number; digest_weekday: number; timezone: string }>(
      `SELECT p.user_id, p.digest, p.digest_hour, p.digest_weekday, p.timezone
       FROM notification_preferences p JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL WHERE p.digest <> 'off'`,
    );
    let created = 0;
    for (const u of users) {
      const local = localParts(now, u.timezone);
      if (local.hour < u.digest_hour || (u.digest === 'weekly' && local.weekday !== u.digest_weekday)) continue;
      const key = `${u.digest}:${local.date}`;
      if ((await this.db.query(`SELECT 1 FROM digests WHERE user_id = $1 AND period_key = $2`, [u.user_id, key])).length) continue;
      if (await this.create(u.user_id, u.digest === 'daily' ? 1 : 7, key, now)) created++;
    }
    return created;
  }

  async create(userId: string, days: number, key: string, now = new Date()): Promise<string | null> {
    const from = new Date(now.getTime() - days * 86_400_000);
    const content = await this.build(userId, from, now);
    const [user] = await this.db.query<{ verified: boolean }>(`SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1`, [userId]);
    const mail = !key.startsWith('manual:') && this.email.enabled && Boolean(user?.verified);
    const id = randomUUID();
    return this.db.tx(async (q) => {
      const rows = await q.query(
        `INSERT INTO digests (id, user_id, period_key, period_start, period_end, content, email_status) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (user_id, period_key) DO NOTHING RETURNING id`,
        [id, userId, key, from.toISOString(), now.toISOString(), toJson(content), mail ? 'pending' : 'skipped'],
      );
      if (!rows.length) return null;
      if (mail) await enqueue(q, 'email', { digestId: id }, { idempotencyKey: `digest:${id}`, maxAttempts: 5 });
      await recordActivity(q, {
        userId,
        kind: 'digest.created',
        message: `Summary ready: ${plural(content.totals.changes, 'change')} in the last ${days === 1 ? 'day' : `${days} days`}.`,
        data: { digestId: id },
      });
      return id;
    });
  }

  private async build(userId: string, from: Date, to: Date): Promise<DigestContent> {
    const range = [userId, from.toISOString(), to.toISOString()];
    const within = `FROM detected_changes c JOIN monitors m ON m.id = c.monitor_id AND m.deleted_at IS NULL
      LEFT JOIN change_explanations e ON e.change_id = c.id WHERE c.user_id = $1 AND c.detected_at > $2 AND c.detected_at <= $3`;
    const items = await this.db.query<{ id: string; summary: string | null; category: string; importance_level: string; name: string; detected_at: string | Date }>(
      `SELECT c.id, e.summary, c.category, c.importance_level, m.name, c.detected_at ${within} ORDER BY c.importance_score DESC, c.detected_at DESC LIMIT 15`,
      range,
    );
    const [n] = await this.db.query<{ changes: number; important: number }>(
      `SELECT count(*)::int AS changes, count(*) FILTER (WHERE c.importance_level IN ('high','critical'))::int AS important ${within}`,
      range,
    );
    const [k] = await this.db.query<{ checks: number; failed: number }>(
      `SELECT count(*)::int AS checks, count(*) FILTER (WHERE r.status = 'failed')::int AS failed
       FROM monitor_check_runs r JOIN monitors m ON m.id = r.monitor_id WHERE m.user_id = $1 AND r.started_at > $2 AND r.started_at <= $3`,
      range,
    );
    const failing = await this.db.query<{ id: string; name: string; last_error: string | null }>(
      `SELECT id, name, last_error FROM monitors WHERE user_id = $1 AND deleted_at IS NULL AND status = 'active' AND health IN ('error','auth_required') ORDER BY name LIMIT 10`,
      [userId],
    );
    const content: DigestContent = {
      totals: { changes: n!.changes, important: n!.important, checks: k!.checks, failedChecks: k!.failed },
      items: items.map((i) => ({
        changeId: i.id,
        summary: i.summary ?? i.category.replace(/_/g, ' '),
        monitorName: i.name,
        level: i.importance_level as DigestContent['items'][number]['level'],
        detectedAt: new Date(i.detected_at).toISOString(),
      })),
      failing: failing.map((f) => ({ monitorId: f.id, name: f.name, error: f.last_error })),
      ai: null,
    };
    if (items.length) {
      content.ai = await this.ai.summarize(userId, {
        totals: content.totals,
        changes: content.items.map(({ summary, monitorName, level }) => ({ summary, monitorName, level })),
      });
    }
    return content;
  }

  handleEmail = async (job: Job): Promise<void> => {
    const [d] = await this.db.query<{ id: string; content: unknown; period_start: string | Date; period_end: string | Date; email_status: string; email: string }>(
      `SELECT d.*, u.email FROM digests d JOIN users u ON u.id = d.user_id WHERE d.id = $1 AND u.deleted_at IS NULL`,
      [String(job.payload.digestId)],
    );
    if (!d || d.email_status !== 'pending') return;
    const c = (typeof d.content === 'string' ? JSON.parse(d.content) : d.content) as DigestContent;
    const days = Math.round((new Date(d.period_end).getTime() - new Date(d.period_start).getTime()) / 86_400_000);
    const when = days === 1 ? 'in the last day' : 'this week';
    const heading = c.totals.changes ? `${plural(c.totals.changes, 'change')} ${when}` : `Nothing changed ${when}`;
    const mail = renderEmail({
      heading,
      paragraphs: [
        ...(c.ai ? [`${c.ai.summary} (Written by AI.)`] : []),
        `${plural(c.totals.checks, 'check')} ran${c.totals.failedChecks ? `, ${c.totals.failedChecks} failed` : ''}.`,
        ...(c.failing.length ? [`Needs attention: ${c.failing.map((f) => f.name).join(', ')}.`] : []),
      ],
      items: c.items.map((i) => ({ title: i.summary, note: `${i.monitorName} · ${i.level}`, url: `${this.webOrigin}/app/changes/${i.changeId}` })),
      button: { label: 'Open PULSE', url: `${this.webOrigin}/app/insights` },
      footer: 'You receive this because summaries are on in your PULSE settings.',
    });
    try {
      await this.email.send({ to: d.email, subject: `PULSE summary: ${heading.toLowerCase()}`, ...mail });
      await this.db.query(`UPDATE digests SET email_status = 'sent' WHERE id = $1`, [d.id]);
    } catch (err) {
      if (job.attempts < job.max_attempts) throw new RetryableError((err as Error).message);
      await this.db.query(`UPDATE digests SET email_status = 'failed' WHERE id = $1`, [d.id]);
    }
  };
}
