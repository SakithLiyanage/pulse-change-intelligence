import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createMonitorSchema, type CheckRunDto, type MonitorDto, type MonitorStatus, type UpdateMonitorInput } from '@pulse/shared';
import { DB, toJson, type Db } from '../database/db.js';
import { CONFIG, type AppConfig } from '../config.js';
import { AppError, notFound } from '../common/http.js';
import { audit, recordActivity } from '../common/activity.js';
import { FetchError, validateTargetUrl } from '../pipeline/acquisition/safe-fetch.js';
import { cancelQueued, enqueue } from '../pipeline/queue.js';

type CreateInput = z.infer<typeof createMonitorSchema>;

export interface MonitorRowFull {
  id: string;
  name: string;
  url: string;
  host: string;
  type: MonitorDto['type'];
  status: 'active' | 'paused' | 'disabled';
  health: string;
  sensitivity: MonitorDto['sensitivity'];
  importance: MonitorDto['importance'];
  instructions: string | null;
  last_checked_at: string | Date | null;
  last_changed_at: string | Date | null;
  last_error: string | null;
  created_at: string | Date;
  mode: 'full_page' | 'element';
  selected_text: string | null;
  notify_min_level: MonitorDto['notifyMinLevel'];
  interval_minutes: number;
  next_check_at: string | Date | null;
  current_text: string | null;
  previous_text: string | null;
  change_count: string | number;
  collections: unknown;
  fingerprint?: unknown;
  ignore_selectors: string[];
  rendering: MonitorDto['rendering'];
  keywords: string[];
  ignore_keywords: string[];
  recent_checks: unknown;
}

const iso = (v: string | Date | null | undefined) => (v ? new Date(v).toISOString() : null);

export function displayStatus(status: string, health: string): MonitorStatus {
  if (status === 'paused') return 'paused';
  if (status === 'disabled') return 'disabled';
  if (health === 'checking') return 'checking';
  if (health === 'changed') return 'changed';
  if (health === 'error') return 'error';
  if (health === 'auth_required') return 'auth_required';
  return 'active';
}

export function toMonitorDto(r: MonitorRowFull): MonitorDto {
  const checks = (typeof r.recent_checks === 'string' ? JSON.parse(r.recent_checks) : r.recent_checks) as MonitorDto['recentChecks'];
  const collections = (typeof r.collections === 'string' ? JSON.parse(r.collections) : r.collections) as MonitorDto['collections'] | null;
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    host: r.host,
    type: r.type,
    mode: r.mode,
    status: displayStatus(r.status, r.health),
    sensitivity: r.sensitivity,
    importance: r.importance,
    notifyMinLevel: r.notify_min_level,
    intervalMinutes: r.interval_minutes,
    instructions: r.instructions,
    selectedText: r.selected_text,
    currentValue: r.current_text ? r.current_text.slice(0, 600) : null,
    previousValue: r.previous_text ? r.previous_text.slice(0, 600) : null,
    lastCheckedAt: iso(r.last_checked_at),
    lastChangedAt: iso(r.last_changed_at),
    nextCheckAt: r.status === 'active' ? iso(r.next_check_at) : null,
    lastError: r.last_error,
    changeCount: Number(r.change_count ?? 0),
    ignoreSelectors: r.ignore_selectors,
    rendering: r.rendering,
    keywords: r.keywords,
    ignoreKeywords: r.ignore_keywords,
    recentChecks: checks.map((c) => ({ status: c.status, at: new Date(c.at).toISOString() })),
    collections: (collections ?? []).filter((c) => c && c.id),
    createdAt: new Date(r.created_at).toISOString(),
  };
}

const SELECT_MONITOR = `
  SELECT m.*, t.mode, t.selected_text, t.fingerprint, t.rendering, r.notify_min_level, r.ignore_selectors, r.keywords, r.ignore_keywords, s.interval_minutes, s.next_check_at,
    (SELECT e.text FROM extracted_content e WHERE e.snapshot_id = m.current_snapshot_id) AS current_text,
    (SELECT c.before_text FROM detected_changes c WHERE c.monitor_id = m.id ORDER BY c.detected_at DESC LIMIT 1) AS previous_text,
    (SELECT count(*) FROM detected_changes c WHERE c.monitor_id = m.id) AS change_count,
    COALESCE((SELECT json_agg(json_build_object('status', x.status, 'at', x.started_at) ORDER BY x.started_at)
       FROM (SELECT status, started_at FROM monitor_check_runs WHERE monitor_id = m.id ORDER BY started_at DESC LIMIT 24) x), '[]'::json) AS recent_checks,
    COALESCE((SELECT json_agg(json_build_object('id', col.id, 'name', col.name, 'color', col.color) ORDER BY col.name)
       FROM collection_monitors cm JOIN collections col ON col.id = cm.collection_id AND col.deleted_at IS NULL
       WHERE cm.monitor_id = m.id), '[]'::json) AS collections
  FROM monitors m
  JOIN monitor_targets t ON t.monitor_id = m.id
  JOIN monitor_rules r ON r.monitor_id = m.id
  JOIN monitor_schedules s ON s.monitor_id = m.id`;

export interface ListQuery {
  q?: string;
  status?: string;
  type?: string;
  collectionId?: string;
  sort?: 'created' | 'name' | 'last_changed' | 'last_checked';
  limit?: number;
  offset?: number;
}

@Injectable()
export class MonitorsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async create(userId: string, input: CreateInput, meta: { ip?: string } = {}): Promise<MonitorDto> {
    let url: URL;
    try {
      url = validateTargetUrl(input.url, this.config.ALLOW_PRIVATE_NETWORK_TARGETS);
    } catch (err) {
      if (err instanceof FetchError) throw new AppError(422, err.code, err.message);
      throw err;
    }
    if (input.intervalMinutes < this.config.MIN_INTERVAL_MINUTES) {
      throw new AppError(422, 'INTERVAL_TOO_SHORT', `The minimum check interval is ${this.config.MIN_INTERVAL_MINUTES} minutes.`);
    }
    const count = await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM monitors WHERE user_id = $1 AND deleted_at IS NULL`, [userId]);
    if (Number(count[0]?.n) >= 500) throw new AppError(422, 'LIMIT_REACHED', 'You have reached the maximum of 500 monitors.');

    const id = randomUUID();
    await this.db.tx(async (q) => {
      await q.query(
        `INSERT INTO monitors (id, user_id, name, url, host, type, sensitivity, importance, instructions) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, userId, input.name, url.toString(), url.host, input.type, input.sensitivity, input.importance, input.instructions || null],
      );
      await q.query(`INSERT INTO monitor_targets (monitor_id, mode, fingerprint, selected_text, rendering) VALUES ($1,$2,$3,$4,$5)`, [
        id,
        input.mode,
        input.fingerprint ? toJson(input.fingerprint) : null,
        input.selectedText?.slice(0, 2000) ?? input.fingerprint?.textSample ?? null,
        input.rendering,
      ]);
      await q.query(`INSERT INTO monitor_rules (monitor_id, ignore_selectors, notify_min_level, keywords, ignore_keywords) VALUES ($1,$2,$3,$4,$5)`, [
        id,
        input.ignoreSelectors,
        input.notifyMinLevel,
        input.keywords,
        input.ignoreKeywords,
      ]);
      // First check runs right away to capture the baseline.
      await q.query(`INSERT INTO monitor_schedules (monitor_id, interval_minutes, next_check_at) VALUES ($1,$2,now())`, [id, input.intervalMinutes]);
      if (input.collectionIds.length) {
        await q.query(
          `INSERT INTO collection_monitors (collection_id, monitor_id)
           SELECT c.id, $2 FROM collections c WHERE c.id = ANY($1::uuid[]) AND c.user_id = $3 AND c.deleted_at IS NULL ON CONFLICT DO NOTHING`,
          [input.collectionIds, id, userId],
        );
      }
      await recordActivity(q, { userId, monitorId: id, kind: 'monitor.created', message: `Started monitoring "${input.name}" on ${url.host}.` });
      await audit(q, { userId, action: 'monitor.create', targetType: 'monitor', targetId: id, ip: meta.ip });
    });
    return this.get(userId, id);
  }

  async list(userId: string, query: ListQuery): Promise<{ items: MonitorDto[]; total: number }> {
    const where = ['m.user_id = $1', 'm.deleted_at IS NULL'];
    const params: unknown[] = [userId];
    if (query.q) {
      params.push(`%${query.q.replace(/[%_\\]/g, '\\$&')}%`);
      where.push(`(m.name ILIKE $${params.length} OR m.url ILIKE $${params.length})`);
    }
    if (query.type) {
      params.push(query.type);
      where.push(`m.type = $${params.length}`);
    }
    if (query.status) {
      const map: Record<string, string> = {
        paused: `m.status = 'paused'`,
        disabled: `m.status = 'disabled'`,
        active: `m.status = 'active' AND m.health IN ('ok','pending')`,
        checking: `m.status = 'active' AND m.health = 'checking'`,
        changed: `m.status = 'active' AND m.health = 'changed'`,
        error: `m.status = 'active' AND m.health = 'error'`,
        auth_required: `m.status = 'active' AND m.health = 'auth_required'`,
      };
      if (map[query.status]) where.push(map[query.status]!);
    }
    if (query.collectionId) {
      params.push(query.collectionId);
      where.push(`EXISTS (SELECT 1 FROM collection_monitors cm WHERE cm.monitor_id = m.id AND cm.collection_id = $${params.length})`);
    }
    const order = {
      created: 'm.created_at DESC',
      name: 'lower(m.name) ASC',
      last_changed: 'm.last_changed_at DESC NULLS LAST',
      last_checked: 'm.last_checked_at DESC NULLS LAST',
    }[query.sort ?? 'created'];
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);
    const total = await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM monitors m WHERE ${where.join(' AND ')}`, params);
    const rows = await this.db.query<MonitorRowFull>(`${SELECT_MONITOR} WHERE ${where.join(' AND ')} ORDER BY ${order}, m.id LIMIT ${limit} OFFSET ${offset}`, params);
    return { items: rows.map(toMonitorDto), total: Number(total[0]?.n ?? 0) };
  }

  /** Every read goes through user_id: a monitor owned by someone else is indistinguishable from a missing one. */
  async get(userId: string, id: string): Promise<MonitorDto> {
    return toMonitorDto(await this.getRow(userId, id));
  }

  async getRow(userId: string, id: string): Promise<MonitorRowFull> {
    if (!isUuid(id)) throw notFound('Monitor');
    const rows = await this.db.query<MonitorRowFull>(`${SELECT_MONITOR} WHERE m.id = $1 AND m.user_id = $2 AND m.deleted_at IS NULL`, [id, userId]);
    if (!rows[0]) throw notFound('Monitor');
    return rows[0];
  }

  async update(userId: string, id: string, input: UpdateMonitorInput): Promise<MonitorDto> {
    const current = await this.getRow(userId, id);
    if (input.intervalMinutes !== undefined && input.intervalMinutes < this.config.MIN_INTERVAL_MINUTES) {
      throw new AppError(422, 'INTERVAL_TOO_SHORT', `The minimum check interval is ${this.config.MIN_INTERVAL_MINUTES} minutes.`);
    }
    await this.db.tx(async (q) => {
      await q.query(
        `UPDATE monitors SET name = COALESCE($3, name), type = COALESCE($4, type), sensitivity = COALESCE($5, sensitivity),
           importance = COALESCE($6, importance), instructions = CASE WHEN $7::boolean THEN $8 ELSE instructions END,
           status = COALESCE($9, status), health = CASE WHEN $9 = 'active' AND status = 'paused' THEN 'pending' ELSE health END, updated_at = now()
         WHERE id = $1 AND user_id = $2`,
        [id, userId, input.name ?? null, input.type ?? null, input.sensitivity ?? null, input.importance ?? null, input.instructions !== undefined, input.instructions ?? null, input.status ?? null],
      );
      if (input.rendering) await q.query(`UPDATE monitor_targets SET rendering = $2, updated_at = now() WHERE monitor_id = $1`, [id, input.rendering]);
      if (input.notifyMinLevel || input.ignoreSelectors || input.keywords || input.ignoreKeywords) {
        await q.query(`UPDATE monitor_rules SET notify_min_level = COALESCE($2, notify_min_level), ignore_selectors = COALESCE($3, ignore_selectors),
           keywords = COALESCE($4, keywords), ignore_keywords = COALESCE($5, ignore_keywords), updated_at = now() WHERE monitor_id = $1`, [
          id,
          input.notifyMinLevel ?? null,
          input.ignoreSelectors ?? null,
          input.keywords ?? null,
          input.ignoreKeywords ?? null,
        ]);
      }
      if (input.intervalMinutes) {
        await q.query(`UPDATE monitor_schedules SET interval_minutes = $2::int, next_check_at = LEAST(next_check_at, now() + make_interval(mins => $2::int)), updated_at = now() WHERE monitor_id = $1`, [
          id,
          input.intervalMinutes,
        ]);
      }
      if (input.status === 'paused' && current.status !== 'paused') {
        await cancelQueued(q, 'check', 'monitorId', id);
        await recordActivity(q, { userId, monitorId: id, kind: 'monitor.paused', message: `Paused "${current.name}".` });
      } else if (input.status === 'active' && current.status === 'paused') {
        await q.query(`UPDATE monitor_schedules SET next_check_at = now() WHERE monitor_id = $1`, [id]);
        await recordActivity(q, { userId, monitorId: id, kind: 'monitor.resumed', message: `Resumed "${current.name}".` });
      } else {
        await recordActivity(q, { userId, monitorId: id, kind: 'monitor.updated', message: `Updated settings of "${input.name ?? current.name}".` });
      }
    });
    return this.get(userId, id);
  }

  async remove(userId: string, id: string, meta: { ip?: string } = {}) {
    const current = await this.getRow(userId, id);
    await this.db.tx(async (q) => {
      await q.query(`UPDATE monitors SET deleted_at = now(), status = 'disabled', updated_at = now() WHERE id = $1 AND user_id = $2`, [id, userId]);
      await q.query(`DELETE FROM collection_monitors WHERE monitor_id = $1`, [id]);
      await cancelQueued(q, 'check', 'monitorId', id);
      await recordActivity(q, { userId, monitorId: id, kind: 'monitor.deleted', message: `Deleted "${current.name}".` });
      await audit(q, { userId, action: 'monitor.delete', targetType: 'monitor', targetId: id, ip: meta.ip });
    });
  }

  async checkNow(userId: string, id: string): Promise<{ queued: boolean }> {
    const m = await this.getRow(userId, id);
    if (m.status !== 'active') throw new AppError(409, 'MONITOR_PAUSED', 'Resume the monitor before checking it.');
    // At most one manual check per monitor per minute.
    const slot = Math.floor(Date.now() / 60_000);
    const jobId = await enqueue(this.db, 'check', { monitorId: id, manual: true }, { idempotencyKey: `manual:${id}:${slot}` });
    return { queued: Boolean(jobId) };
  }

  async bulk(userId: string, ids: string[], action: 'pause' | 'resume' | 'delete' | 'check_now') {
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (const id of ids) {
      try {
        if (action === 'pause') await this.update(userId, id, { status: 'paused' });
        else if (action === 'resume') await this.update(userId, id, { status: 'active' });
        else if (action === 'delete') await this.remove(userId, id);
        else await this.checkNow(userId, id);
        results.push({ id, ok: true });
      } catch (err) {
        results.push({ id, ok: false, error: (err as AppError).code ?? 'ERROR' });
      }
    }
    return { results };
  }

  async checkRuns(userId: string, id: string, limit = 30): Promise<CheckRunDto[]> {
    await this.getRow(userId, id);
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM monitor_check_runs WHERE monitor_id = $1 ORDER BY started_at DESC LIMIT $2`, [id, Math.min(limit, 100)]);
    return rows.map((r) => ({
      id: r.id as string,
      status: r.status as CheckRunDto['status'],
      startedAt: iso(r.started_at as string)!,
      finishedAt: iso(r.finished_at as string | null),
      durationMs: (r.duration_ms as number | null) ?? null,
      httpStatus: (r.http_status as number | null) ?? null,
      errorCode: (r.error_code as string | null) ?? null,
      errorMessage: (r.error_message as string | null) ?? null,
      changeCount: Number(r.change_count ?? 0),
    }));
  }

  /** Price / numeric history for charts: one point per snapshot that carried prices. */
  async valueHistory(userId: string, id: string) {
    const monitor = await this.getRow(userId, id);
    const rows = await this.db.query<{ captured_at: string | Date; data: unknown }>(
      `SELECT s.captured_at, e.data FROM monitor_snapshots s JOIN extracted_content e ON e.snapshot_id = s.id
       WHERE s.monitor_id = $1 ORDER BY s.captured_at DESC LIMIT 500`,
      [id],
    );
    const points = rows
      .reverse()
      .map((r) => {
        const data = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as { prices?: Array<{ amount: number; currency: string | null }> };
        const p = data.prices?.[0];
        return p ? { at: new Date(r.captured_at).toISOString(), value: p.amount, currency: p.currency } : null;
      })
      .filter((p) => p !== null);
    // Unchanged checks do not store a snapshot; extend the last known price to the latest check.
    const last = points[points.length - 1];
    const checked = iso(monitor.last_checked_at);
    if (last && checked && checked > last.at) points.push({ ...last, at: checked });
    return points;
  }
}

export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
