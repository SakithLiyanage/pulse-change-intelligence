/** Email layout and account emails (address confirmation, password reset). */
import { randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../database/db.js';
import { randomToken, sha256 } from '../auth/crypto.js';
import { enqueue, RetryableError, type Job } from './queue.js';
import type { EmailSender } from './notifier.js';

const e = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface EmailContent {
  heading: string;
  paragraphs: string[];
  items?: Array<{ title: string; note: string; url: string }>;
  button?: { label: string; url: string };
  footer: string;
}

/** One layout for every email; all values are escaped. Returns the HTML and plain-text parts. */
export function renderEmail(c: EmailContent): { html: string; text: string } {
  const items = (c.items ?? [])
    .map((i) => `<tr><td style="padding:12px 0;border-top:1px solid #e4e6ee"><a href="${e(i.url)}" style="color:#1b1f2b;font-weight:600;text-decoration:none">${e(i.title)}</a><br><span style="color:#666f85;font-size:13px">${e(i.note)}</span></td></tr>`)
    .join('');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f5f9;padding:32px 16px;font:15px/1.55 -apple-system,'Segoe UI',Roboto,sans-serif;color:#1b1f2b">
<table role="presentation" align="center" width="100%" style="max-width:560px;margin:auto;background:#fff;border-radius:14px;border:1px solid #e4e6ee"><tr><td style="padding:28px">
<p style="margin:0 0 20px;font-weight:700;color:#5a49d6">PULSE</p><h1 style="margin:0 0 12px;font-size:20px;line-height:1.35">${e(c.heading)}</h1>
${c.paragraphs.map((p) => `<p style="margin:0 0 14px">${e(p)}</p>`).join('')}
${items ? `<table role="presentation" width="100%" style="margin:6px 0 16px">${items}</table>` : ''}
${c.button ? `<p style="margin:20px 0 4px"><a href="${e(c.button.url)}" style="display:inline-block;background:#5a49d6;color:#fff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:9px">${e(c.button.label)}</a></p>` : ''}
</td></tr></table><p style="max-width:560px;margin:16px auto 0;color:#666f85;font-size:12px;text-align:center">${e(c.footer)}</p></body></html>`;
  const text = [
    c.heading,
    ...c.paragraphs,
    ...(c.items ?? []).map((i) => `- ${i.title}\n  ${i.note}\n  ${i.url}`),
    ...(c.button ? [`${c.button.label}: ${c.button.url}`] : []),
    c.footer,
  ].join('\n\n');
  return { html, text };
}

export type AccountEmailKind = 'verify' | 'reset';
const TTL_HOURS: Record<AccountEmailKind, number> = { verify: 48, reset: 1 };

export const queueAccountEmail = (q: Queryable, kind: AccountEmailKind, userId: string) => enqueue(q, 'email', { account: kind, userId }, { maxAttempts: 4 });

export class AccountMailer {
  constructor(
    private readonly db: Db,
    private readonly email: EmailSender,
    private readonly webOrigin: string,
  ) {}

  /** The token is created here, at send time, so its plaintext exists only in the email itself. */
  handle = async (job: Job): Promise<void> => {
    const kind = job.payload.account as AccountEmailKind;
    const [user] = await this.db.query<{ id: string; email: string; display_name: string; email_verified_at: unknown }>(
      `SELECT id, email, display_name, email_verified_at FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [String(job.payload.userId)],
    );
    if (!user || !this.email.enabled || (kind === 'verify' && user.email_verified_at)) return;
    const token = randomToken(32);
    await this.db.query(`INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1,$2,$3,$4,$5)`, [
      randomUUID(), user.id, kind, sha256(token), new Date(Date.now() + TTL_HOURS[kind] * 3_600_000).toISOString(),
    ]);
    // The token sits in the fragment: browsers never send it in requests, logs or Referer headers.
    const content: EmailContent =
      kind === 'verify'
        ? {
            heading: 'Confirm your email address',
            paragraphs: [`Hi ${user.display_name}, confirm this address to receive alerts and summaries from PULSE by email.`, 'The link works for 48 hours.'],
            button: { label: 'Confirm email', url: `${this.webOrigin}/verify-email#token=${token}` },
            footer: 'If you did not create a PULSE account, you can ignore this email.',
          }
        : {
            heading: 'Reset your password',
            paragraphs: ['Someone asked to reset the password of your PULSE account. The link works once, for one hour.'],
            button: { label: 'Choose a new password', url: `${this.webOrigin}/reset-password#token=${token}` },
            footer: 'If you did not ask for this, ignore this email. Your password stays the same.',
          };
    try {
      await this.email.send({ to: user.email, subject: `${content.heading} · PULSE`, ...renderEmail(content) });
    } catch (err) {
      throw new RetryableError((err as Error).message);
    }
  };
}
