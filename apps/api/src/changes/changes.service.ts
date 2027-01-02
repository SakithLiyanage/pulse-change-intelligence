import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ChangeDetailDto, ChangeDto, ExtractedSummary, FeedbackVerdict } from '@pulse/shared';
import { DB, type Db } from '../database/db.js';
import { notFound } from '../common/http.js';
import { recordActivity } from '../common/activity.js';
import { isUuid } from '../monitors/monitors.service.js';

const json = <T>(v: unknown, fallback: T): T => (v === null || v === undefined ? fallback : typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));

const SELECT = `
  SELECT c.*, m.name AS monitor_name, m.url AS monitor_url,
    e.generator, e.model, e.summary, e.previous AS e_previous, e.current AS e_current, e.facts, e.inferences, e.suggested_action
  FROM detected_changes c
  JOIN monitors m ON m.id = c.monitor_id AND m.deleted_at IS NULL
  LEFT JOIN change_explanations e ON e.change_id = c.id`;

function toDto(r: Record<string, unknown>): ChangeDto {
  return {
    id: r.id as string,
    monitorId: r.monitor_id as string,
    monitorName: r.monitor_name as string,
    monitorUrl: r.monitor_url as string,
    category: r.category as string,
    before: (r.before_text as string | null) ?? null,
    after: (r.after_text as string | null) ?? null,
    details: json(r.details, {}),
    confidence: Number(r.confidence),
    importanceScore: Number(r.importance_score),
    importanceLevel: r.importance_level as ChangeDto['importanceLevel'],
    importanceFactors: json(r.importance_factors, []),
    source: r.source as string,
    status: r.status as ChangeDto['status'],
    detectedAt: new Date(r.detected_at as string).toISOString(),
    explanation: r.summary
      ? {
          generator: r.generator as 'template' | 'ai',
          summary: r.summary as string,
          previous: (r.e_previous as string | null) ?? null,
          current: (r.e_current as string | null) ?? null,
          facts: json(r.facts, []),
          inferences: json(r.inferences, []),
          suggestedAction: (r.suggested_action as string | null) ?? null,
          model: (r.model as string | null) ?? null,
        }
      : null,
  };
}

export interface ChangeQuery {
  monitorId?: string;
  level?: string;
  category?: string;
  status?: string;
  /** Matches the monitor name, the text on either side and the explanation. */
  q?: string;
  /** Only changes found in the last n days. */
  days?: number;
  limit?: number;
  offset?: number;
  sort?: 'recent' | 'importance';
}

@Injectable()
export class ChangesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async list(userId: string, q: ChangeQuery): Promise<{ items: ChangeDto[]; total: number; counts: Record<string, number> }> {
    const where = ['c.user_id = $1'];
    const params: unknown[] = [userId];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.monitorId) add('c.monitor_id = ?', q.monitorId);
    if (q.category) add('c.category = ?', q.category);
    if (q.level) {
      const levels = ['informational', 'low', 'medium', 'high', 'critical'];
      add('c.importance_level = ANY(?::text[])', levels.slice(Math.max(0, levels.indexOf(q.level))));
    }
    if (q.days) add('c.detected_at > now() - make_interval(days => ?::int)', q.days);
    if (q.q) add('(m.name ILIKE ? OR c.before_text ILIKE ? OR c.after_text ILIKE ? OR e.summary ILIKE ?)', `%${q.q.replace(/[%_\\]/g, '\\$&')}%`);
    // Counted before the status filter, so each review state can show how many it holds.
    const groups = await this.db.query<{ status: string; n: number }>(
      `SELECT c.status, count(*)::int AS n FROM detected_changes c JOIN monitors m ON m.id = c.monitor_id AND m.deleted_at IS NULL
       LEFT JOIN change_explanations e ON e.change_id = c.id WHERE ${where.join(' AND ')} GROUP BY 1`,
      params,
    );
    const counts = Object.fromEntries(groups.map((g) => [g.status, g.n]));
    const total = q.status ? (counts[q.status] ?? 0) : groups.reduce((n, g) => n + g.n, 0);
    if (q.status) add('c.status = ?', q.status);
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const offset = Math.max(q.offset ?? 0, 0);
    const rows = await this.db.query<Record<string, unknown>>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY ${q.sort === 'importance' ? 'c.importance_score DESC, c.detected_at DESC' : 'c.detected_at DESC, c.importance_score DESC'}, c.id LIMIT ${limit} OFFSET ${offset}`, params);
    return { items: rows.map(toDto), total, counts };
  }

  async get(userId: string, id: string): Promise<ChangeDetailDto> {
    if (!isUuid(id)) throw notFound('Change');
    const rows = await this.db.query<Record<string, unknown>>(`${SELECT} WHERE c.id = $1 AND c.user_id = $2`, [id, userId]);
    const r = rows[0];
    if (!r) throw notFound('Change');
    const snap = async (snapshotId: unknown) => {
      if (!snapshotId) return null;
      const s = await this.db.query<{ text: string; data: unknown; captured_at: string | Date }>(
        `SELECT e.text, e.data, s.captured_at FROM monitor_snapshots s JOIN extracted_content e ON e.snapshot_id = s.id WHERE s.id = $1`,
        [snapshotId],
      );
      return s[0] ?? null;
    };
    const [prev, curr] = await Promise.all([snap(r.previous_snapshot_id), snap(r.current_snapshot_id)]);
    const summary = (s: Awaited<ReturnType<typeof snap>>): ExtractedSummary | null => {
      if (!s) return null;
      const d = json<{ prices?: ExtractedSummary['prices']; dates?: ExtractedSummary['dates']; states?: string[]; headings?: string[] }>(s.data, {});
      return {
        prices: (d.prices ?? []).slice(0, 20).map((p) => ({ raw: p.raw, amount: p.amount, currency: p.currency })),
        dates: (d.dates ?? []).slice(0, 20).map((x) => ({ raw: x.raw, iso: x.iso })),
        states: d.states ?? [],
        headings: (d.headings ?? []).slice(0, 20),
      };
    };
    return {
      ...toDto(r),
      textDiff: json(r.text_diff, []),
      previousText: prev?.text.slice(0, 20_000) ?? null,
      currentText: curr?.text.slice(0, 20_000) ?? null,
      previousSnapshotId: (r.previous_snapshot_id as string | null) ?? null,
      currentSnapshotId: (r.current_snapshot_id as string | null) ?? null,
      previousCapturedAt: prev ? new Date(prev.captured_at).toISOString() : null,
      currentCapturedAt: curr ? new Date(curr.captured_at).toISOString() : null,
      extracted: { previous: summary(prev), current: summary(curr) },
    };
  }

  async feedback(userId: string, id: string, verdict: FeedbackVerdict, note?: string): Promise<ChangeDto> {
    const change = await this.get(userId, id);
    await this.db.tx(async (q) => {
      await q.query(`INSERT INTO change_feedback (id, change_id, user_id, verdict, category, note) VALUES ($1,$2,$3,$4,$5,$6)`, [
        randomUUID(),
        id,
        userId,
        verdict,
        change.category,
        note ?? null,
      ]);
      await q.query(`UPDATE detected_changes SET status = $3, updated_at = now() WHERE id = $1 AND user_id = $2`, [id, userId, verdict]);
      // Once a change is triaged, the monitor no longer needs attention.
      await q.query(
        `UPDATE monitors SET health = 'ok', updated_at = now() WHERE id = $1 AND health = 'changed'
           AND NOT EXISTS (SELECT 1 FROM detected_changes WHERE monitor_id = $1 AND status = 'new')`,
        [change.monitorId],
      );
      await recordActivity(q, {
        userId,
        monitorId: change.monitorId,
        kind: 'change.feedback',
        message: `Marked a change on "${change.monitorName}" as ${verdict.replace('_', ' ')}.`,
        data: { changeId: id, verdict },
      });
    });
    return toDto((await this.db.query<Record<string, unknown>>(`${SELECT} WHERE c.id = $1 AND c.user_id = $2`, [id, userId]))[0]!);
  }
}
