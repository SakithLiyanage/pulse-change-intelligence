import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  collectionMembersSchema,
  collectionSchema,
  createApiKeySchema,
  loginSchema,
  onboardingSchema,
  updateCollectionSchema,
  type ActivityDto,
  type ApiKeyDto,
  type CollectionDto,
  type OverviewDto,
} from '@pulse/shared';
import { DB, isUniqueViolation, type Db } from '../database/db.js';
import { CONFIG, type AppConfig } from '../config.js';
import { Public, Scope, SessionOnly } from '../auth/auth.guard.js';
import { AppError, Auth, clientIp, notFound, ZodPipe, type AuthContext } from '../common/http.js';
import { audit } from '../common/activity.js';
import { newApiKey, verifyPassword } from '../auth/crypto.js';
import { isUuid } from '../monitors/monitors.service.js';
import { BLOB_STORE, type BlobStore } from '../pipeline/blob-store.js';
import { SESSION_COOKIE } from '../auth/auth.service.js';
import { PipelineService } from '../pipeline/pipeline.service.js';

const json = <T>(v: unknown, f: T): T => (v == null ? f : typeof v === 'string' ? JSON.parse(v) : (v as T));
const toActivity = (r: Record<string, unknown>): ActivityDto => ({
  id: r.id as string,
  kind: r.kind as string,
  message: r.message as string,
  monitorId: (r.monitor_id as string | null) ?? null,
  data: json(r.data, {}),
  createdAt: new Date(r.created_at as string).toISOString(),
});

const duplicateCollection = () => new AppError(409, 'DUPLICATE', 'A collection with this name already exists.');
const asDuplicate = (err: unknown): never => {
  throw isUniqueViolation(err) ? duplicateCollection() : err;
};

@Controller()
export class WorkspaceController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(PipelineService) private readonly pipeline: PipelineService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /* ---------------------------------------------------------------------------- health */

  @Public()
  @Get('health')
  async health() {
    const started = Date.now();
    await this.db.query('SELECT 1');
    return { status: 'ok', db: this.db.kind, dbLatencyMs: Date.now() - started, role: this.pipeline.role, workers: this.pipeline.metrics() };
  }

  /* -------------------------------------------------------------------------- overview */

  @Get('overview')
  async overview(@Auth() auth: AuthContext): Promise<OverviewDto> {
    const u = auth.userId;
    const [mon] = await this.db.query<Record<string, string>>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'active')::text AS active,
              count(*) FILTER (WHERE status = 'active' AND health IN ('ok','pending','changed','checking'))::text AS healthy,
              count(*) FILTER (WHERE status = 'active' AND health = 'error')::text AS erroring,
              count(*) FILTER (WHERE status = 'active' AND health = 'auth_required')::text AS auth_required,
              count(*) FILTER (WHERE status = 'paused')::text AS paused
       FROM monitors WHERE user_id = $1 AND deleted_at IS NULL`,
      [u],
    );
    const [checks] = await this.db.query<Record<string, string>>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE r.status IN ('baseline','unchanged','changed'))::text AS succeeded,
              count(*) FILTER (WHERE r.status = 'failed')::text AS failed,
              count(*) FILTER (WHERE r.started_at > now() - interval '1 day')::text AS last24h
       FROM monitor_check_runs r JOIN monitors m ON m.id = r.monitor_id WHERE m.user_id = $1 AND m.deleted_at IS NULL`,
      [u],
    );
    const [ch] = await this.db.query<Record<string, string>>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE importance_level IN ('high','critical'))::text AS important,
              count(*) FILTER (WHERE importance_level = 'critical')::text AS critical,
              count(*) FILTER (WHERE detected_at > now() - interval '7 days')::text AS last7d
       FROM detected_changes c JOIN monitors m ON m.id = c.monitor_id AND m.deleted_at IS NULL WHERE c.user_id = $1`,
      [u],
    );
    const perDay = await this.db.query<{ day: string; count: string; important: string }>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, count(c.id)::text AS count,
              count(c.id) FILTER (WHERE c.importance_level IN ('high','critical'))::text AS important
       FROM generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()), interval '1 day') AS d(day)
       LEFT JOIN detected_changes c ON c.user_id = $1 AND date_trunc('day', c.detected_at) = d.day
         AND EXISTS (SELECT 1 FROM monitors m WHERE m.id = c.monitor_id AND m.deleted_at IS NULL)
       GROUP BY d.day ORDER BY d.day`,
      [u],
    );
    const topHosts = await this.db.query<{ host: string; changes: string }>(
      `SELECT m.host, count(c.id)::text AS changes FROM detected_changes c JOIN monitors m ON m.id = c.monitor_id AND m.deleted_at IS NULL
       WHERE c.user_id = $1 AND c.detected_at > now() - interval '30 days' GROUP BY m.host ORDER BY count(c.id) DESC LIMIT 5`,
      [u],
    );
    // Upcoming dates found in the current snapshot of deadline monitors.
    const deadlineRows = await this.db.query<{ id: string; name: string; data: unknown }>(
      `SELECT m.id, m.name, e.data FROM monitors m JOIN extracted_content e ON e.snapshot_id = m.current_snapshot_id
       WHERE m.user_id = $1 AND m.deleted_at IS NULL AND m.type = 'deadline' LIMIT 100`,
      [u],
    );
    const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
    const upcoming = deadlineRows
      .flatMap((r) =>
        json<{ dates?: Array<{ iso: string; context: string }> }>(r.data, {}).dates?.map((d) => ({
          monitorId: r.id,
          monitorName: r.name,
          date: d.iso,
          daysRemaining: Math.round((Date.parse(`${d.iso}T00:00:00Z`) - today) / 86_400_000),
          context: d.context,
        })) ?? [],
      )
      .filter((d) => d.daysRemaining >= 0)
      .sort((a, b) => a.daysRemaining - b.daysRemaining)
      .slice(0, 6);
    const recent = await this.db.query<Record<string, unknown>>(`SELECT * FROM activity_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 8`, [u]);
    const n = (v: string | undefined) => Number(v ?? 0);
    return {
      activeMonitors: n(mon?.active),
      totalMonitors: n(mon?.total),
      checks: { total: n(checks?.total), succeeded: n(checks?.succeeded), failed: n(checks?.failed), last24h: n(checks?.last24h) },
      changes: { total: n(ch?.total), important: n(ch?.important), critical: n(ch?.critical), last7d: n(ch?.last7d) },
      health: { healthy: n(mon?.healthy), erroring: n(mon?.erroring), authRequired: n(mon?.auth_required), paused: n(mon?.paused) },
      changesPerDay: perDay.map((d) => ({ day: d.day, count: n(d.count), important: n(d.important) })),
      topHosts: topHosts.map((h) => ({ host: h.host, changes: n(h.changes) })),
      upcomingDeadlines: upcoming,
      recentActivity: recent.map(toActivity),
    };
  }

  /* -------------------------------------------------------------------------- activity */

  @Get('activity')
  async activity(@Auth() auth: AuthContext, @Query('monitorId') monitorId?: string, @Query('kind') kind?: string, @Query('before') before?: string, @Query('q') q?: string) {
    const where = ['user_id = $1'];
    const params: unknown[] = [auth.userId];
    if (monitorId && isUuid(monitorId)) params.push(monitorId), where.push(`monitor_id = $${params.length}`);
    if (kind && /^[a-z.]+$/.test(kind)) params.push(`${kind}%`), where.push(`kind LIKE $${params.length}`);
    if (typeof q === 'string' && q.trim()) params.push(`%${q.trim().slice(0, 200).replace(/[%_\\]/g, '\\$&')}%`), where.push(`message ILIKE $${params.length}`);
    // The cursor is "<time>_<id>": several events can share a time, and the time keeps its microseconds.
    const [time = '', id = ''] = typeof before === 'string' ? before.split('_') : [];
    if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(time) && !Number.isNaN(Date.parse(time))) {
      params.push(time, isUuid(id) ? id : '00000000-0000-0000-0000-000000000000');
      where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS exact FROM activity_events WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT 100`,
      params,
    );
    const last = rows[99];
    return { items: rows.map(toActivity), nextCursor: last ? `${last.exact as string}_${last.id as string}` : null };
  }

  /* ----------------------------------------------------------------------- collections */

  @Get('collections')
  @Scope('monitors:read')
  async collections(@Auth() auth: AuthContext): Promise<CollectionDto[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT c.*, (SELECT count(*) FROM collection_monitors cm JOIN monitors m ON m.id = cm.monitor_id AND m.deleted_at IS NULL WHERE cm.collection_id = c.id)::int AS monitor_count
       FROM collections c WHERE c.user_id = $1 AND c.deleted_at IS NULL ORDER BY lower(c.name)`,
      [auth.userId],
    );
    return rows.map((r) => ({ id: r.id as string, name: r.name as string, color: r.color as string, monitorCount: Number(r.monitor_count), createdAt: new Date(r.created_at as string).toISOString() }));
  }

  @Post('collections')
  @Scope('monitors:write')
  async createCollection(@Auth() auth: AuthContext, @Body(new ZodPipe(collectionSchema)) body: z.infer<typeof collectionSchema>) {
    const dup = await this.db.query(`SELECT 1 FROM collections WHERE user_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL`, [auth.userId, body.name]);
    if (dup.length) throw duplicateCollection();
    const id = randomUUID();
    await this.db.query(`INSERT INTO collections (id, user_id, name, color) VALUES ($1,$2,$3,$4)`, [id, auth.userId, body.name, body.color]).catch(asDuplicate);
    return { id, name: body.name, color: body.color, monitorCount: 0, createdAt: new Date().toISOString() };
  }

  @Patch('collections/:id')
  @Scope('monitors:write')
  async renameCollection(@Auth() auth: AuthContext, @Param('id') id: string, @Body(new ZodPipe(updateCollectionSchema)) body: z.infer<typeof updateCollectionSchema>) {
    if (!isUuid(id)) throw notFound('Collection');
    const rows = await this.db.query(
      `UPDATE collections SET name = COALESCE($3, name), color = COALESCE($4, color), updated_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`,
      [id, auth.userId, body.name ?? null, body.color ?? null],
    ).catch(asDuplicate);
    if (!rows.length) throw notFound('Collection');
    return { ok: true };
  }

  @Delete('collections/:id')
  @HttpCode(204)
  @Scope('monitors:write')
  async deleteCollection(@Auth() auth: AuthContext, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Collection');
    const rows = await this.db.query(`UPDATE collections SET deleted_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`, [id, auth.userId]);
    if (!rows.length) throw notFound('Collection');
    await this.db.query(`DELETE FROM collection_monitors WHERE collection_id = $1`, [id]);
  }

  @Post('collections/:id/monitors')
  @HttpCode(200)
  @Scope('monitors:write')
  async addToCollection(@Auth() auth: AuthContext, @Param('id') id: string, @Body(new ZodPipe(collectionMembersSchema)) body: { monitorIds: string[] }) {
    await this.ownCollection(auth.userId, id);
    const rows = await this.db.query(
      `INSERT INTO collection_monitors (collection_id, monitor_id)
       SELECT $1, m.id FROM monitors m WHERE m.id = ANY($2::uuid[]) AND m.user_id = $3 AND m.deleted_at IS NULL
       ON CONFLICT DO NOTHING RETURNING monitor_id`,
      [id, body.monitorIds, auth.userId],
    );
    return { added: rows.length };
  }

  @Post('collections/:id/monitors/remove')
  @HttpCode(200)
  @Scope('monitors:write')
  async removeFromCollection(@Auth() auth: AuthContext, @Param('id') id: string, @Body(new ZodPipe(collectionMembersSchema)) body: { monitorIds: string[] }) {
    await this.ownCollection(auth.userId, id);
    const rows = await this.db.query(`DELETE FROM collection_monitors WHERE collection_id = $1 AND monitor_id = ANY($2::uuid[]) RETURNING monitor_id`, [id, body.monitorIds]);
    return { removed: rows.length };
  }

  private async ownCollection(userId: string, id: string) {
    if (!isUuid(id)) throw notFound('Collection');
    const rows = await this.db.query(`SELECT 1 FROM collections WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`, [id, userId]);
    if (!rows.length) throw notFound('Collection');
  }

  /* -------------------------------------------------------------------------- api keys */

  @Get('api-keys')
  @SessionOnly()
  async apiKeys(@Auth() auth: AuthContext): Promise<ApiKeyDto[]> {
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`, [auth.userId]);
    return rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      prefix: r.prefix as string,
      scopes: r.scopes as string[],
      lastUsedAt: r.last_used_at ? new Date(r.last_used_at as string).toISOString() : null,
      createdAt: new Date(r.created_at as string).toISOString(),
    }));
  }

  /** The plaintext key is returned exactly once. */
  @Post('api-keys')
  @SessionOnly()
  async createApiKey(@Auth() auth: AuthContext, @Body(new ZodPipe(createApiKeySchema)) body: z.infer<typeof createApiKeySchema>, @Req() req: Request) {
    const active = await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL`, [auth.userId]);
    if (Number(active[0]?.n) >= 20) throw new AppError(422, 'LIMIT_REACHED', 'Revoke an existing key first (maximum 20).');
    const { key, prefix, hash } = newApiKey();
    const id = randomUUID();
    await this.db.query(`INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes) VALUES ($1,$2,$3,$4,$5,$6)`, [id, auth.userId, body.name, prefix, hash, body.scopes]);
    await audit(this.db, { userId: auth.userId, action: 'api_key.create', targetType: 'api_key', targetId: id, ip: clientIp(req) });
    return { id, name: body.name, prefix, scopes: body.scopes, key, createdAt: new Date().toISOString() };
  }

  @Delete('api-keys/:id')
  @HttpCode(204)
  @SessionOnly()
  async revokeApiKey(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    if (!isUuid(id)) throw notFound('API key');
    const rows = await this.db.query(`UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id`, [id, auth.userId]);
    if (!rows.length) throw notFound('API key');
    await audit(this.db, { userId: auth.userId, action: 'api_key.revoke', targetType: 'api_key', targetId: id, ip: clientIp(req) });
  }

  /** Lets the extension verify its key and show who it is connected as. */
  @Get('extension/whoami')
  @Scope('monitors:read')
  async whoami(@Auth() auth: AuthContext) {
    const rows = await this.db.query<{ email: string; display_name: string }>(`SELECT email, display_name FROM users WHERE id = $1`, [auth.userId]);
    return { email: rows[0]?.email, displayName: rows[0]?.display_name, scopes: auth.scopes, dashboardUrl: this.config.WEB_ORIGIN };
  }

  /* -------------------------------------------------------------------------- settings */

  @Patch('settings/onboarding')
  async onboarding(@Auth() auth: AuthContext, @Body(new ZodPipe(onboardingSchema)) body: z.infer<typeof onboardingSchema>) {
    await this.db.query(
      `UPDATE user_settings SET interests = $2, onboarding_completed_at = CASE WHEN $3::boolean THEN COALESCE(onboarding_completed_at, now()) ELSE onboarding_completed_at END, updated_at = now() WHERE user_id = $1`,
      [auth.userId, body.interests, body.completed ?? false],
    );
    return { ok: true };
  }

  /** Full data export (GDPR-style). Raw HTML is excluded; normalized snapshot text is included. */
  @Get('settings/export')
  @SessionOnly()
  async exportData(@Auth() auth: AuthContext, @Res() res: Response) {
    const u = auth.userId;
    const q = (sql: string) => this.db.query(sql, [u]);
    const data = {
      exportedAt: new Date().toISOString(),
      user: (await q(`SELECT id, email, display_name, created_at FROM users WHERE id = $1`))[0],
      settings: (await q(`SELECT interests, onboarding_completed_at FROM user_settings WHERE user_id = $1`))[0],
      notificationPreferences: (await q(`SELECT in_app, browser, email, min_level, quiet_start_hour, quiet_end_hour, timezone, digest, digest_hour, digest_weekday FROM notification_preferences WHERE user_id = $1`))[0],
      monitors: await q(
        `SELECT m.id, m.name, m.url, m.type, m.status, m.sensitivity, m.importance, m.instructions, m.created_at, t.mode, t.fingerprint, t.selected_text, s.interval_minutes, r.ignore_selectors, r.notify_min_level, r.keywords, r.ignore_keywords, t.rendering
         FROM monitors m JOIN monitor_targets t ON t.monitor_id = m.id JOIN monitor_schedules s ON s.monitor_id = m.id JOIN monitor_rules r ON r.monitor_id = m.id
         WHERE m.user_id = $1 AND m.deleted_at IS NULL`,
      ),
      snapshots: await q(`SELECT s.id, s.monitor_id, s.captured_at, s.final_url, e.text FROM monitor_snapshots s JOIN extracted_content e ON e.snapshot_id = s.id JOIN monitors m ON m.id = s.monitor_id WHERE m.user_id = $1 ORDER BY s.captured_at`),
      changes: await q(`SELECT c.*, e.summary, e.facts, e.inferences FROM detected_changes c LEFT JOIN change_explanations e ON e.change_id = c.id WHERE c.user_id = $1`),
      feedback: await q(`SELECT change_id, verdict, note, created_at FROM change_feedback WHERE user_id = $1`),
      collections: await q(
        `SELECT c.id, c.name, c.color, c.created_at, COALESCE((SELECT json_agg(cm.monitor_id) FROM collection_monitors cm WHERE cm.collection_id = c.id), '[]'::json) AS monitor_ids
         FROM collections c WHERE c.user_id = $1 AND c.deleted_at IS NULL`,
      ),
      // Without signing secrets. Slack and Discord addresses are secrets themselves, so only their host is included.
      webhooks: await q(`SELECT id, name, CASE WHEN format = 'json' THEN url ELSE split_part(url, '/', 3) END AS url, format, min_level, enabled, created_at FROM webhooks WHERE user_id = $1`),
      summaries: await q(`SELECT period_start, period_end, content, created_at FROM digests WHERE user_id = $1 ORDER BY created_at`),
      notifications: await q(`SELECT id, title, body, importance_level, created_at, read_at FROM notifications WHERE user_id = $1`),
      activity: await q(`SELECT kind, message, created_at FROM activity_events WHERE user_id = $1 ORDER BY created_at`),
    };
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-disposition', `attachment; filename="pulse-export-${new Date().toISOString().slice(0, 10)}.json"`);
    res.send(JSON.stringify(data, null, 2));
  }

  /** Permanently deletes the account and all its data. Requires the password again. */
  @Post('settings/delete-account')
  @HttpCode(200)
  @SessionOnly()
  async deleteAccount(@Auth() auth: AuthContext, @Body(new ZodPipe(loginSchema.pick({ password: true }))) body: { password: string }, @Res({ passthrough: true }) res: Response) {
    const rows = await this.db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [auth.userId]);
    if (!rows[0] || !(await verifyPassword(body.password, rows[0].password_hash))) throw new AppError(403, 'INVALID_CREDENTIALS', 'Password is incorrect.');
    const monitors = await this.db.query<{ id: string }>(`SELECT id FROM monitors WHERE user_id = $1`, [auth.userId]);
    await this.db.tx(async (q) => {
      await q.query(`UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE status = 'queued' AND queue = 'check' AND payload->>'monitorId' = ANY($1::text[])`, [monitors.map((m) => m.id)]);
      await q.query(`UPDATE audit_logs SET ip = NULL, user_agent = NULL, metadata = '{}' WHERE user_id = $1`, [auth.userId]);
      await audit(q, { userId: null, action: 'account.delete', targetType: 'user', targetId: auth.userId });
      await q.query(`DELETE FROM users WHERE id = $1`, [auth.userId]); // cascades to all owned rows
    });
    for (const m of monitors) await this.blobs.deletePrefix(`monitors/${m.id}`);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { deleted: true };
  }
}
