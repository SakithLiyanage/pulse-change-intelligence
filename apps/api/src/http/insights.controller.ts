import { Body, Controller, Get, Inject, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import type { DigestContent, DigestDto, ImportanceLevel, InsightsDto, SuggestionDto } from '@pulse/shared';
import { DB, type Db } from '../database/db.js';
import { Auth, enforceRate, RateLimiter, ZodPipe, type AuthContext } from '../common/http.js';
import { PipelineService } from '../pipeline/pipeline.service.js';

const digestLimiter = new RateLimiter(10, 60 * 60_000);
const daysQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });
const createDigest = z.object({ days: z.union([z.literal(1), z.literal(7), z.literal(30)]) });

@Controller('insights')
export class InsightsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PipelineService) private readonly pipeline: PipelineService,
  ) {}

  @Get()
  async insights(@Auth() auth: AuthContext, @Query(new ZodPipe(daysQuery)) { days }: { days: number }): Promise<InsightsDto> {
    const p = [auth.userId, days];
    const since = `now() - make_interval(days => $2::int)`;
    const changes = `FROM detected_changes c JOIN monitors m ON m.id = c.monitor_id AND m.deleted_at IS NULL WHERE c.user_id = $1 AND c.detected_at > ${since}`;
    const categories = await this.db.query<{ category: string; count: number }>(`SELECT c.category, count(*)::int AS count ${changes} GROUP BY c.category ORDER BY 2 DESC, 1`, p);
    const levels = await this.db.query<{ level: ImportanceLevel; count: number }>(`SELECT c.importance_level AS level, count(*)::int AS count ${changes} GROUP BY 1`, p);
    const busiest = await this.db.query<{ id: string; name: string; changes: number; important: number }>(
      `SELECT m.id, m.name, count(*)::int AS changes, count(*) FILTER (WHERE c.importance_level IN ('high','critical'))::int AS important ${changes} GROUP BY m.id, m.name ORDER BY 3 DESC, 2 LIMIT 6`,
      p,
    );
    const [checks] = await this.db.query<{ checks: number; succeeded: number; avg: number | null }>(
      `SELECT count(*)::int AS checks, count(*) FILTER (WHERE r.status IN ('baseline','unchanged','changed'))::int AS succeeded, round(avg(r.duration_ms))::int AS avg
       FROM monitor_check_runs r JOIN monitors m ON m.id = r.monitor_id AND m.deleted_at IS NULL WHERE m.user_id = $1 AND r.status <> 'running' AND r.started_at > ${since}`,
      p,
    );
    const [reviewed] = await this.db.query<{ total: number; useful: number; dismissed: number }>(
      `SELECT count(*) FILTER (WHERE c.status <> 'new')::int AS total, count(*) FILTER (WHERE c.status IN ('important','resolved'))::int AS useful,
              count(*) FILTER (WHERE c.status IN ('not_important','false_positive'))::int AS dismissed ${changes}`,
      p,
    );
    return {
      days,
      categories,
      levels,
      busiest: busiest.map((b) => ({ monitorId: b.id, name: b.name, changes: b.changes, important: b.important })),
      reliability: { checks: checks!.checks, succeeded: checks!.succeeded, avgDurationMs: checks!.avg },
      reviewed: reviewed!,
      suggestions: await this.suggestions(auth.userId),
      ai: await this.pipeline.ai.status(auth.userId),
    };
  }

  /** Rule-based tuning advice. Each item names its evidence; most can be applied with one PATCH. */
  private async suggestions(userId: string): Promise<SuggestionDto[]> {
    const rows = await this.db.query<{ id: string; name: string; sensitivity: string; health: string; failures: number; interval: number; dismissed: number; useful: number; quiet: boolean }>(
      `SELECT m.id, m.name, m.sensitivity, m.health, m.consecutive_failures AS failures, s.interval_minutes AS interval,
              count(c.id) FILTER (WHERE c.status IN ('not_important','false_positive'))::int AS dismissed,
              count(c.id) FILTER (WHERE c.status IN ('important','resolved'))::int AS useful,
              COALESCE(m.last_changed_at, m.created_at) < now() - interval '14 days' AS quiet
       FROM monitors m JOIN monitor_schedules s ON s.monitor_id = m.id
       LEFT JOIN detected_changes c ON c.monitor_id = m.id AND c.detected_at > now() - interval '30 days'
       WHERE m.user_id = $1 AND m.deleted_at IS NULL AND m.status = 'active' GROUP BY m.id, s.interval_minutes ORDER BY m.name`,
      [userId],
    );
    const out: SuggestionDto[] = [];
    for (const r of rows) {
      const base = { monitorId: r.id, monitorName: r.name };
      if (r.health === 'auth_required') out.push({ ...base, reason: 'The page asks for a sign-in, which PULSE does not do.', action: 'Pause', patch: { status: 'paused' } });
      else if (r.failures >= 3) out.push({ ...base, reason: `The last ${r.failures} checks failed.`, action: 'Review', patch: null });
      else if (r.dismissed >= 3 && r.useful === 0 && r.sensitivity !== 'low') {
        out.push({ ...base, reason: `You dismissed ${r.dismissed} changes here and kept none.`, action: 'Lower sensitivity', patch: { sensitivity: r.sensitivity === 'high' ? 'medium' : 'low' } });
      } else if (r.quiet && r.interval < 360) out.push({ ...base, reason: 'Nothing has changed for two weeks.', action: 'Check every 6 hours', patch: { intervalMinutes: 360 } });
    }
    return out.slice(0, 8);
  }

  @Get('digests')
  async digests(@Auth() auth: AuthContext): Promise<DigestDto[]> {
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM digests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [auth.userId]);
    return rows.map((r) => ({
      id: r.id as string,
      periodStart: new Date(r.period_start as string).toISOString(),
      periodEnd: new Date(r.period_end as string).toISOString(),
      scheduled: !(r.period_key as string).startsWith('manual:'),
      emailStatus: r.email_status as DigestDto['emailStatus'],
      content: (typeof r.content === 'string' ? JSON.parse(r.content) : r.content) as DigestContent,
    }));
  }

  @Post('digests')
  async createDigest(@Auth() auth: AuthContext, @Body(new ZodPipe(createDigest)) body: z.infer<typeof createDigest>) {
    enforceRate(digestLimiter, auth.userId);
    return { id: await this.pipeline.digests.create(auth.userId, body.days, `manual:${Date.now()}`) };
  }
}
