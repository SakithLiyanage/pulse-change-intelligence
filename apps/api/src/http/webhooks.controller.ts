import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { createWebhookSchema, updateWebhookSchema, type WebhookDeliveryDto, type WebhookDto } from '@pulse/shared';
import { DB, type Db } from '../database/db.js';
import { CONFIG, type AppConfig } from '../config.js';
import { SessionOnly } from '../auth/auth.guard.js';
import { randomToken } from '../auth/crypto.js';
import { AppError, Auth, clientIp, enforceRate, notFound, RateLimiter, ZodPipe, type AuthContext } from '../common/http.js';
import { audit } from '../common/activity.js';
import { isUuid } from '../monitors/monitors.service.js';
import { FetchError, validateTargetUrl } from '../pipeline/acquisition/safe-fetch.js';
import { queueWebhook } from '../pipeline/webhooks.js';

const testLimiter = new RateLimiter(10, 10 * 60_000);
type Row = Record<string, unknown>;

const toDelivery = (r: Row): WebhookDeliveryDto => ({
  id: r.id as string,
  event: r.event as string,
  status: r.status as WebhookDeliveryDto['status'],
  attempts: Number(r.attempts),
  httpStatus: (r.http_status as number | null) ?? null,
  error: (r.last_error as string | null) ?? null,
  createdAt: new Date(r.created_at as string).toISOString(),
});

@Controller('webhooks')
@SessionOnly()
export class WebhooksController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  async list(@Auth() auth: AuthContext): Promise<WebhookDto[]> {
    const rows = await this.db.query<Row>(
      `SELECT w.*, (SELECT row_to_json(d) FROM (SELECT * FROM webhook_deliveries WHERE webhook_id = w.id ORDER BY created_at DESC LIMIT 1) d) AS last
       FROM webhooks w WHERE w.user_id = $1 ORDER BY w.created_at`,
      [auth.userId],
    );
    return rows.map((r) => {
      const last = (typeof r.last === 'string' ? JSON.parse(r.last) : r.last) as Row | null;
      return {
        id: r.id as string,
        name: r.name as string,
        url: r.format === 'json' ? (r.url as string) : `${new URL(r.url as string).host}/…`,
        format: r.format as WebhookDto['format'],
        minLevel: r.min_level as WebhookDto['minLevel'],
        enabled: Boolean(r.enabled),
        createdAt: new Date(r.created_at as string).toISOString(),
        lastDelivery: last && toDelivery(last),
      };
    });
  }

  /** The signing secret is returned once. */
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createWebhookSchema)) body: z.infer<typeof createWebhookSchema>, @Req() req: Request) {
    let url: URL;
    try {
      url = validateTargetUrl(body.url, this.config.ALLOW_PRIVATE_NETWORK_TARGETS);
    } catch (err) {
      if (err instanceof FetchError) throw new AppError(422, err.code, err.message.replace('monitored', 'used'));
      throw err;
    }
    if (body.format === 'slack' && !/(^|\.)slack\.com$/.test(url.hostname)) throw new AppError(422, 'INVALID_URL', 'A Slack webhook address starts with https://hooks.slack.com/.');
    if (body.format === 'discord' && !/(^|\.)discord(app)?\.com$/.test(url.hostname)) throw new AppError(422, 'INVALID_URL', 'A Discord webhook address starts with https://discord.com/api/webhooks/.');
    const [n] = await this.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM webhooks WHERE user_id = $1`, [auth.userId]);
    if (n!.n >= 20) throw new AppError(422, 'LIMIT_REACHED', 'Delete an existing webhook first (maximum 20).');
    const id = randomUUID();
    const secret = `whsec_${randomToken(24)}`;
    await this.db.query(`INSERT INTO webhooks (id, user_id, name, url, format, secret, min_level) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, auth.userId, body.name, url.toString(), body.format, secret, body.minLevel]);
    await audit(this.db, { userId: auth.userId, action: 'webhook.create', targetType: 'webhook', targetId: id, ip: clientIp(req) });
    return { id, secret: body.format === 'json' ? secret : null };
  }

  @Patch(':id')
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body(new ZodPipe(updateWebhookSchema)) body: z.infer<typeof updateWebhookSchema>) {
    await this.own(auth.userId, id);
    await this.db.query(
      `UPDATE webhooks SET name = COALESCE($2, name), min_level = COALESCE($3, min_level), enabled = COALESCE($4::boolean, enabled),
         consecutive_failures = CASE WHEN $4::boolean THEN 0 ELSE consecutive_failures END, updated_at = now() WHERE id = $1`,
      [id, body.name ?? null, body.minLevel ?? null, body.enabled ?? null],
    );
    return { ok: true };
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    await this.own(auth.userId, id);
    await this.db.query(`DELETE FROM webhooks WHERE id = $1`, [id]);
    await audit(this.db, { userId: auth.userId, action: 'webhook.delete', targetType: 'webhook', targetId: id, ip: clientIp(req) });
  }

  @Post(':id/test')
  @HttpCode(202)
  async test(@Auth() auth: AuthContext, @Param('id') id: string) {
    await this.own(auth.userId, id);
    enforceRate(testLimiter, auth.userId);
    return { deliveryId: await queueWebhook(this.db, id, 'test', null) };
  }

  @Get(':id/deliveries')
  async deliveries(@Auth() auth: AuthContext, @Param('id') id: string): Promise<WebhookDeliveryDto[]> {
    await this.own(auth.userId, id);
    return (await this.db.query<Row>(`SELECT * FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT 20`, [id])).map(toDelivery);
  }

  private async own(userId: string, id: string) {
    if (!isUuid(id) || !(await this.db.query(`SELECT 1 FROM webhooks WHERE id = $1 AND user_id = $2`, [id, userId])).length) throw notFound('Webhook');
  }
}
