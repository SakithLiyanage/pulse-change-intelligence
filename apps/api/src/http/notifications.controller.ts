import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { notificationPreferencesSchema, type NotificationDto, type NotificationPreferencesDto } from '@pulse/shared';
import { DB, type Db } from '../database/db.js';
import { Scope } from '../auth/auth.guard.js';
import { Auth, badRequest, notFound, ZodPipe, type AuthContext } from '../common/http.js';
import { IMPORTANCE_LEVELS } from '@pulse/shared';
import { DEFAULT_PREFS, type Prefs } from '../pipeline/notifier.js';
import { isUuid } from '../monitors/monitors.service.js';

const json = <T>(v: unknown, f: T): T => (v == null ? f : typeof v === 'string' ? JSON.parse(v) : (v as T));

function toDto(r: Record<string, unknown>): NotificationDto {
  return {
    id: r.id as string,
    title: r.title as string,
    body: r.body as string,
    importanceLevel: r.importance_level as NotificationDto['importanceLevel'],
    monitorId: (r.monitor_id as string | null) ?? null,
    changeId: (r.change_id as string | null) ?? null,
    readAt: r.read_at ? new Date(r.read_at as string).toISOString() : null,
    createdAt: new Date(r.created_at as string).toISOString(),
    deliveries: json(r.deliveries, []),
  };
}

const prefsDto = (p: Prefs): NotificationPreferencesDto => ({
  inApp: p.in_app,
  browser: p.browser,
  email: p.email,
  minLevel: p.min_level as NotificationPreferencesDto['minLevel'],
  quietStartHour: p.quiet_start_hour,
  quietEndHour: p.quiet_end_hour,
  timezone: p.timezone,
  digest: p.digest,
  digestHour: p.digest_hour,
  digestWeekday: p.digest_weekday,
});

@Controller('notifications')
export class NotificationsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get()
  @Scope('notifications:read')
  async list(@Auth() auth: AuthContext, @Query('unread') unread?: string, @Query('limit') limitRaw?: string, @Query('level') level?: string) {
    const from = (IMPORTANCE_LEVELS as readonly string[]).indexOf(level ?? '');
    const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT n.*, COALESCE((SELECT json_agg(json_build_object('channel', d.channel, 'status', d.status, 'attempts', d.attempts, 'lastError', d.last_error) ORDER BY d.channel)
                FROM notification_deliveries d WHERE d.notification_id = n.id), '[]'::json) AS deliveries
       FROM notifications n WHERE n.user_id = $1 ${unread === 'true' ? 'AND n.read_at IS NULL' : ''} AND ($2::text[] IS NULL OR n.importance_level = ANY($2::text[]))
       ORDER BY n.created_at DESC LIMIT ${limit}`,
      [auth.userId, from > 0 ? IMPORTANCE_LEVELS.slice(from) : null],
    );
    const count = await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [auth.userId]);
    return { items: rows.map(toDto), unread: Number(count[0]?.n ?? 0) };
  }

  @Post(':id/read')
  @HttpCode(200)
  @Scope('notifications:read')
  async read(@Auth() auth: AuthContext, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Notification');
    const rows = await this.db.query(`UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id`, [id, auth.userId]);
    if (!rows.length) throw notFound('Notification');
    return { ok: true };
  }

  @Post('read-all')
  @HttpCode(200)
  @Scope('notifications:read')
  async readAll(@Auth() auth: AuthContext) {
    await this.db.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [auth.userId]);
    return { ok: true };
  }

  @Get('preferences')
  async getPrefs(@Auth() auth: AuthContext) {
    const rows = await this.db.query<Prefs>(`SELECT * FROM notification_preferences WHERE user_id = $1`, [auth.userId]);
    return prefsDto(rows[0] ?? DEFAULT_PREFS);
  }

  @Patch('preferences')
  async setPrefs(@Auth() auth: AuthContext, @Body(new ZodPipe(notificationPreferencesSchema)) body: z.infer<typeof notificationPreferencesSchema>) {
    if (body.timezone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: body.timezone });
      } catch {
        throw badRequest('Unknown time zone.');
      }
    }
    await this.db.query(
      `INSERT INTO notification_preferences (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [auth.userId],
    );
    await this.db.query(
      `UPDATE notification_preferences SET
         in_app = COALESCE($2, in_app), browser = COALESCE($3, browser), email = COALESCE($4, email), min_level = COALESCE($5, min_level),
         quiet_start_hour = CASE WHEN $6::boolean THEN $7::smallint ELSE quiet_start_hour END,
         quiet_end_hour = CASE WHEN $8::boolean THEN $9::smallint ELSE quiet_end_hour END,
         timezone = COALESCE($10, timezone), digest = COALESCE($11, digest), digest_hour = COALESCE($12, digest_hour),
         digest_weekday = COALESCE($13, digest_weekday), updated_at = now()
       WHERE user_id = $1`,
      [
        auth.userId, body.inApp ?? null, body.browser ?? null, body.email ?? null, body.minLevel ?? null,
        body.quietStartHour !== undefined, body.quietStartHour ?? null, body.quietEndHour !== undefined, body.quietEndHour ?? null, body.timezone ?? null,
        body.digest ?? null, body.digestHour ?? null, body.digestWeekday ?? null,
      ],
    );
    return this.getPrefs(auth);
  }
}

/**
 * Endpoints for the browser extension (API-key authenticated). The extension pulls pending browser
 * deliveries and acknowledges them; acknowledged deliveries are never returned again.
 */
@Controller('extension')
export class ExtensionController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get('notifications/pending')
  @Scope('notifications:read')
  async pending(@Auth() auth: AuthContext) {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT d.id AS delivery_id, n.id, n.title, n.body, n.importance_level, n.change_id, n.monitor_id, n.created_at
       FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
       WHERE n.user_id = $1 AND d.channel = 'browser' AND d.status = 'pending' AND d.not_before <= now()
       ORDER BY n.created_at ASC LIMIT 20`,
      [auth.userId],
    );
    return {
      items: rows.map((r) => ({
        deliveryId: r.delivery_id as string,
        notificationId: r.id as string,
        title: r.title as string,
        body: r.body as string,
        importanceLevel: r.importance_level as string,
        changeId: (r.change_id as string | null) ?? null,
        monitorId: (r.monitor_id as string | null) ?? null,
        createdAt: new Date(r.created_at as string).toISOString(),
      })),
    };
  }

  @Post('notifications/ack')
  @HttpCode(200)
  @Scope('notifications:read')
  async ack(@Auth() auth: AuthContext, @Body(new ZodPipe(z.object({ deliveryIds: z.array(z.string().uuid()).min(1).max(50) }))) body: { deliveryIds: string[] }) {
    const rows = await this.db.query(
      `UPDATE notification_deliveries d SET status = 'sent', attempts = attempts + 1, delivered_at = now(), updated_at = now()
       FROM notifications n WHERE n.id = d.notification_id AND n.user_id = $1 AND d.id = ANY($2::uuid[]) AND d.channel = 'browser' AND d.status = 'pending'
       RETURNING d.id`,
      [auth.userId, body.deliveryIds],
    );
    return { acknowledged: rows.length };
  }
}
