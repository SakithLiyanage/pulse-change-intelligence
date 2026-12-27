/**
 * Webhook delivery. Destinations are user-supplied URLs, so requests go through safeFetch (private networks
 * blocked, no redirects) and JSON requests are signed:
 *   X-Pulse-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../database/db.js';
import { enqueue, RetryableError, type Job } from './queue.js';
import { safeFetch, type SafeFetchOptions } from './acquisition/safe-fetch.js';
import { recordActivity } from '../common/activity.js';

const DISABLE_AFTER = 20;

export const signature = (secret: string, body: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

export async function queueWebhook(q: Queryable, webhookId: string, event: 'change.detected' | 'test', changeId: string | null): Promise<string> {
  const id = randomUUID();
  await q.query(`INSERT INTO webhook_deliveries (id, webhook_id, change_id, event) VALUES ($1,$2,$3,$4)`, [id, webhookId, changeId, event]);
  await enqueue(q, 'webhook', { deliveryId: id }, { idempotencyKey: `webhook:${id}`, maxAttempts: event === 'test' ? 1 : 5 });
  return id;
}

interface Row {
  status: string;
  event: string;
  created_at: string | Date;
  webhook_id: string;
  user_id: string;
  name: string;
  url: string;
  format: 'json' | 'slack' | 'discord';
  secret: string;
  enabled: boolean;
  change_id: string | null;
  category: string | null;
  importance_level: string | null;
  before_text: string | null;
  after_text: string | null;
  detected_at: string | Date | null;
  summary: string | null;
  monitor_id: string | null;
  monitor_name: string | null;
  monitor_url: string | null;
}

export class WebhookSender {
  constructor(
    private readonly db: Db,
    private readonly fetchOptions: SafeFetchOptions,
    private readonly webOrigin: string,
  ) {}

  handle = async (job: Job): Promise<void> => {
    const deliveryId = String(job.payload.deliveryId);
    const [row] = await this.db.query<Row>(
      `SELECT d.status, d.event, d.created_at, w.id AS webhook_id, w.user_id, w.name, w.url, w.format, w.secret, w.enabled,
              c.id AS change_id, c.category, c.importance_level, c.before_text, c.after_text, c.detected_at, e.summary,
              m.id AS monitor_id, m.name AS monitor_name, m.url AS monitor_url
       FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
       LEFT JOIN detected_changes c ON c.id = d.change_id LEFT JOIN change_explanations e ON e.change_id = c.id LEFT JOIN monitors m ON m.id = c.monitor_id
       WHERE d.id = $1`,
      [deliveryId],
    );
    if (!row || row.status !== 'pending') return;
    if (!row.enabled && row.event !== 'test') return this.settle(deliveryId, 'failed', null, 'The webhook was turned off.');

    const body = JSON.stringify(this.payload(deliveryId, row));
    let httpStatus: number | null = null;
    let error: string;
    try {
      const res = await safeFetch(row.url, {
        ...this.fetchOptions,
        timeoutMs: 10_000,
        maxRedirects: 0,
        maxBytes: 1024 * 1024,
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-pulse-event': row.event,
          'x-pulse-delivery': deliveryId,
          ...(row.format === 'json' ? { 'x-pulse-signature': signature(row.secret, body) } : {}),
        },
      });
      httpStatus = res.status;
      if (res.status >= 200 && res.status < 300) {
        await this.settle(deliveryId, 'sent', res.status, null);
        await this.db.query(`UPDATE webhooks SET consecutive_failures = 0 WHERE id = $1`, [row.webhook_id]);
        return;
      }
      error = `The receiver answered HTTP ${res.status}.`;
    } catch (err) {
      error = (err as Error).message;
    }

    const final = job.attempts >= job.max_attempts;
    await this.settle(deliveryId, final ? 'failed' : 'pending', httpStatus, error);
    if (!final) throw new RetryableError(error);
    if (row.event === 'test') return;
    const [hook] = await this.db.query<{ enabled: boolean }>(
      `UPDATE webhooks SET consecutive_failures = consecutive_failures + 1, enabled = enabled AND consecutive_failures + 1 < $2::int, updated_at = now() WHERE id = $1 RETURNING enabled`,
      [row.webhook_id, DISABLE_AFTER],
    );
    await recordActivity(this.db, {
      userId: row.user_id,
      monitorId: row.monitor_id,
      kind: 'notification.failed',
      message: hook?.enabled === false ? `Webhook "${row.name}" was turned off after ${DISABLE_AFTER} failed deliveries.` : `Webhook "${row.name}" failed: ${error}`,
    });
  };

  private async settle(id: string, status: 'pending' | 'sent' | 'failed', httpStatus: number | null, error: string | null) {
    await this.db.query(
      `UPDATE webhook_deliveries SET status = $2::text, attempts = attempts + 1, http_status = $3, last_error = $4, delivered_at = CASE WHEN $2::text = 'sent' THEN now() END WHERE id = $1`,
      [id, status, httpStatus, error?.slice(0, 300) ?? null],
    );
  }

  private payload(deliveryId: string, r: Row): unknown {
    const link = r.change_id ? `${this.webOrigin}/app/changes/${r.change_id}` : `${this.webOrigin}/app/integrations`;
    const summary = r.event === 'test' ? 'Test message from PULSE. This webhook works.' : (r.summary ?? 'A change was detected.');
    if (r.format === 'slack') {
      const safe = summary.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
      return { text: `${safe}\n<${link}|Open in PULSE>` };
    }
    // allowed_mentions: text from a web page must not be able to ping @everyone.
    if (r.format === 'discord') return { content: `${summary}\n<${link}>`.slice(0, 1900), allowed_mentions: { parse: [] } };
    return {
      id: deliveryId,
      event: r.event,
      createdAt: new Date(r.created_at).toISOString(),
      message: summary,
      ...(r.change_id && {
        monitor: { id: r.monitor_id, name: r.monitor_name, url: r.monitor_url },
        change: {
          id: r.change_id,
          category: r.category,
          importance: r.importance_level,
          before: r.before_text?.slice(0, 2000) ?? null,
          after: r.after_text?.slice(0, 2000) ?? null,
          detectedAt: new Date(r.detected_at!).toISOString(),
          url: link,
        },
      }),
    };
  }
}
