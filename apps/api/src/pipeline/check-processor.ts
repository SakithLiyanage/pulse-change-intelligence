/**
 * The monitoring pipeline for one check:
 *   acquire → extract/normalize → snapshot → compare → classify/score → explain → notify → history.
 *
 * Idempotency: changes are keyed by (monitor, dedupe_key) where the key is derived from the
 * previous snapshot, the new content hash and the change itself, and notifications are keyed by change id, so a retried
 * or duplicated job can never produce duplicate changes or alerts.
 */
import { createHash, randomUUID } from 'node:crypto';
import { levelFor, PulseEngine, PulseEngineError, type DetectedChange, type ExtractedContent, type TargetFingerprint } from '@pulse/change-engine';
import { toJson, type Db } from '../database/db.js';
import { FetchError } from './acquisition/safe-fetch.js';
import type { Acquired, Acquirer, Rendering } from './acquisition/acquirer.js';
import type { BlobStore } from './blob-store.js';
import { RetryableError, type Job } from './queue.js';
import type { AiService } from './ai.js';
import type { NotificationDispatcher } from './notifier.js';
import { recordActivity } from '../common/activity.js';
import { Logger } from '../common/logger.js';


interface MonitorRow {
  id: string;
  user_id: string;
  name: string;
  url: string;
  type: 'general' | 'price' | 'deadline' | 'job' | 'documentation' | 'research';
  status: string;
  health: string;
  sensitivity: 'low' | 'medium' | 'high';
  importance: 'low' | 'normal' | 'high' | 'critical';
  instructions: string | null;
  current_snapshot_id: string | null;
  deleted_at: string | null;
  mode: 'full_page' | 'element';
  fingerprint: TargetFingerprint | null;
  ignore_selectors: string[];
  notify_min_level: string;
  rendering: Rendering;
  keywords: string[];
  ignore_keywords: string[];
}

/** How a snapshot was read, kept with it: two snapshots that were read differently cannot simply be compared. */
interface ReadAs {
  rendered?: boolean;
  ignoreSelectors?: string[];
}
type Read = (html: string, baseUrl: string, referenceDate: Date) => ExtractedContent;

/** The AI rewrites the most important explanations of a check. The rest keep the built-in wording. */
export const MAX_AI_EXPLANATIONS = 5;

export interface CheckOutcome {
  status: 'baseline' | 'unchanged' | 'changed' | 'failed' | 'skipped';
  changeIds: string[];
  errorCode?: string;
}

export class CheckProcessor {
  private readonly log = new Logger('check');
  private readonly deterministic = new PulseEngine({ strategy: 'deterministic' });

  constructor(
    private readonly db: Db,
    private readonly acquirer: Acquirer,
    private readonly blobs: BlobStore,
    private readonly ai: AiService,
    private readonly notifier: NotificationDispatcher,
  ) {}

  /** Queue handler. Throws RetryableError for transient failures so the queue retries with backoff. */
  handle = async (job: Job): Promise<void> => {
    const monitorId = String(job.payload.monitorId ?? '');
    const outcome = await this.check(monitorId, { jobId: job.id, attempt: job.attempts, finalAttempt: job.attempts >= job.max_attempts });
    if (outcome.status === 'failed' && outcome.errorCode === 'RETRY') throw new RetryableError('Transient failure; retrying');
  };

  async check(monitorId: string, ctx: { jobId?: string; attempt?: number; finalAttempt?: boolean } = {}): Promise<CheckOutcome> {
    const monitor = await this.loadMonitor(monitorId);
    if (!monitor || monitor.deleted_at || monitor.status !== 'active') return { status: 'skipped', changeIds: [] };

    const runId = randomUUID();
    const started = Date.now();
    // A worker that died mid-check never closed its run.
    await this.db.query(
      `UPDATE monitor_check_runs SET status = 'failed', finished_at = now(), error_code = 'INTERRUPTED', error_message = 'The check was interrupted.'
       WHERE monitor_id = $1 AND status = 'running' AND started_at < now() - interval '15 minutes'`,
      [monitor.id],
    );
    await this.db.query(`INSERT INTO monitor_check_runs (id, monitor_id, job_id, attempt, status) VALUES ($1,$2,$3,$4,'running')`, [
      runId,
      monitor.id,
      ctx.jobId ?? null,
      ctx.attempt ?? 1,
    ]);
    await this.db.query(`UPDATE monitors SET health = 'checking', updated_at = now() WHERE id = $1`, [monitor.id]);

    try {
      // 1. Acquire
      let acquired = await this.acquirer.acquire(monitor.url, monitor.rendering);

      // 2. Extract & normalize
      const now = new Date();
      const engine = this.engineFor(monitor);
      const read: Read = (html, baseUrl, referenceDate) =>
        engine.extract(html, {
          target: monitor.mode === 'element' ? (monitor.fingerprint ?? undefined) : undefined,
          ignoreSelectors: monitor.ignore_selectors,
          baseUrl,
          referenceDate,
        });
      const extract = () => read(acquired.html, acquired.finalUrl, now);
      let extracted = extract();
      if (monitor.mode === 'element' && !extracted.locate.found && monitor.rendering === 'auto' && !acquired.rendered) {
        // The element may only exist after scripts run. Without a usable browser this stays "not found".
        try {
          acquired = await this.acquirer.acquire(monitor.url, 'always');
          extracted = extract();
        } catch (err) {
          if (!(err instanceof FetchError && err.code === 'RENDER_UNAVAILABLE')) throw err;
        }
      }
      if (acquired.rendered && monitor.rendering === 'auto' && extracted.locate.found) {
        // Decide once: switching between plain and rendered HTML would show up as false changes.
        await this.db.query(`UPDATE monitor_targets SET rendering = 'always', updated_at = now() WHERE monitor_id = $1`, [monitor.id]);
      }
      if (monitor.mode === 'element' && !extracted.locate.found) {
        return await this.fail(monitor, runId, started, 'TARGET_NOT_FOUND', 'The selected element could not be found on the page. The page may have been redesigned – re-select it from the extension.', null, false);
      }

      if (monitor.mode === 'full_page' && !extracted.text) {
        // Comparing this would report everything as removed. It is nearly always a problem of the website.
        throw new FetchError('EMPTY_PAGE', 'The page has no text that PULSE can read.', true, acquired.status);
      }

      const previous = monitor.current_snapshot_id ? await this.loadPrevious(monitor, monitor.current_snapshot_id, acquired.rendered, read) : null;
      if (previous && !previous.reread && isIdentical(previous.content, extracted)) {
        // Nothing to compare or store: keep pointing at the existing snapshot so storage grows with changes, not checks.
        return await this.unchanged(monitor, runId, started, previous.snapshotId, acquired, previous.content.text !== extracted.text ? ['Only volatile tokens changed.'] : []);
      }

      // 3. Snapshot (raw HTML to blob storage, normalized content to the database)
      const sha = createHash('sha256').update(acquired.html).digest('hex');
      const snapshotId = randomUUID();
      const storageKey = `monitors/${monitor.id}/${sha}.html.gz`;
      await this.blobs.put(storageKey, Buffer.from(acquired.html, 'utf8'));
      const { text, ...data } = extracted;
      await this.db.tx(async (q) => {
        await q.query(
          `INSERT INTO monitor_snapshots (id, monitor_id, storage_key, sha256, byte_size, content_type, final_url, http_status, locate_strategy, locate_confidence, captured_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [snapshotId, monitor.id, storageKey, sha, acquired.bytes, acquired.contentType, acquired.finalUrl, acquired.status, extracted.locate.strategy, extracted.locate.confidence, now.toISOString()],
        );
        await q.query(`INSERT INTO extracted_content (id, snapshot_id, text, content_hash, structure_hash, data) VALUES ($1,$2,$3,$4,$5,$6)`, [
          randomUUID(),
          snapshotId,
          text,
          extracted.contentHash,
          extracted.structureHash,
          // Stored whole: the next check compares against this, so anything cut here would look like new content.
          // FETCH_MAX_BYTES bounds its size.
          toJson({ ...data, rendered: acquired.rendered, ignoreSelectors: monitor.ignore_selectors } satisfies ReadAs & typeof data),
        ]);
      });

      // 4. Baseline
      if (!previous) {
        await this.finish(monitor, runId, started, 'baseline', snapshotId, acquired.status, acquired.bytes, 0, false);
        const message = monitor.current_snapshot_id ? `Captured a new first snapshot of "${monitor.name}", because the page is now read differently.` : `Captured the first snapshot of "${monitor.name}".`;
        await recordActivity(this.db, { userId: monitor.user_id, monitorId: monitor.id, kind: 'check.baseline', message });
        return { status: 'baseline', changeIds: [] };
      }

      // 5. Compare, classify, score
      const result = await engine.compare({
        previous: previous.content,
        current: extracted,
        context: { type: monitor.type, sensitivity: monitor.sensitivity, importance: monitor.importance, instructions: monitor.instructions ?? undefined, now },
      });
      const relevant = result.changes.filter((c) => matchesKeywords(c, monitor.keywords, monitor.ignore_keywords));
      if (relevant.length < result.changes.length) result.ignored.push(`${result.changes.length - relevant.length} change(s) did not match your keywords.`);
      const adjusted = (await this.applyFeedback(monitor, relevant)).sort((a, b) => b.importance.score - a.importance.score);

      if (adjusted.length === 0) return await this.unchanged(monitor, runId, started, snapshotId, acquired, result.ignored);

      // 6. Persist changes and notify *before* moving the monitor to the new snapshot. Both are idempotent,
      //    so if anything fails here the retry compares the same pair again and no alert is lost or repeated.
      const changeIds: string[] = [];
      for (const [i, change] of adjusted.entries()) {
        changeIds.push(await this.persistChange(monitor, runId, previous.snapshotId, snapshotId, extracted.contentHash, change, result.textDiff, i < MAX_AI_EXPLANATIONS));
      }
      await this.notifier.notifyChanges(monitor.user_id, monitor.id, monitor.notify_min_level, changeIds);

      // 7. Commit and record history
      await this.finish(monitor, runId, started, 'changed', snapshotId, acquired.status, acquired.bytes, changeIds.length, true);
      const top = adjusted.reduce((a, b) => (b.importance.score > a.importance.score ? b : a));
      await recordActivity(this.db, {
        userId: monitor.user_id,
        monitorId: monitor.id,
        kind: 'change.detected',
        message: this.deterministic.explain(top, monitor.name).summary,
        data: { changeIds, importance: top.importance.level },
      });
      return { status: 'changed', changeIds };
    } catch (err) {
      if (err instanceof FetchError) {
        const retry = err.retryable && !ctx.finalAttempt;
        const outcome = await this.fail(monitor, runId, started, err.code, err.message, err.httpStatus ?? null, retry);
        return retry ? { ...outcome, errorCode: 'RETRY' } : outcome;
      }
      if (err instanceof PulseEngineError && err.code === 'UNSUPPORTED_DOCUMENT') {
        return await this.fail(monitor, runId, started, 'UNSUPPORTED_CONTENT', err.message, null, false);
      }
      this.log.error('check crashed', { monitorId, err: (err as Error).stack });
      const retry = !ctx.finalAttempt;
      const outcome = await this.fail(monitor, runId, started, 'INTERNAL', 'An internal error occurred while checking this page.', null, retry);
      return retry ? { ...outcome, errorCode: 'RETRY' } : outcome;
    }
  }

  private engineFor(monitor: MonitorRow): PulseEngine {
    const semantic = this.ai.comparatorFor(monitor.user_id);
    return semantic ? new PulseEngine({ strategy: 'hybrid', semantic }) : this.deterministic;
  }

  /**
   * Learn from feedback: if the user marked at least two changes of this category on this monitor as not important or
   * a false positive, and none as important, lower its importance. Likewise the other way round.
   * A change counts once, with its latest answer.
   */
  private async applyFeedback(monitor: MonitorRow, changes: DetectedChange[]): Promise<DetectedChange[]> {
    if (!changes.length) return changes;
    const rows = await this.db.query<{ category: string; negative: string; positive: string }>(
      `SELECT category,
              count(*) FILTER (WHERE status IN ('not_important','false_positive'))::text AS negative,
              count(*) FILTER (WHERE status = 'important')::text AS positive
       FROM detected_changes WHERE monitor_id = $1 GROUP BY category`,
      [monitor.id],
    );
    const stats = new Map(rows.map((r) => [r.category, { neg: Number(r.negative), pos: Number(r.positive) }]));
    return changes.map((c) => {
      const s = stats.get(c.category);
      if (s && s.neg >= 2 && s.pos === 0) {
        const score = Math.round(c.importance.score * 0.5);
        return {
          ...c,
          importance: {
            score,
            level: levelFor(score),
            factors: [...c.importance.factors, `lowered: you marked ${s.neg} similar changes as not important`],
          },
        };
      }
      if (s && s.pos >= 2 && s.neg === 0) {
        const score = Math.min(100, Math.round(c.importance.score * 1.2));
        return { ...c, importance: { score, level: levelFor(score), factors: [...c.importance.factors, 'raised: you marked similar changes as important'] } };
      }
      return c;
    });
  }

  private async persistChange(
    monitor: MonitorRow,
    runId: string,
    prevSnapshotId: string,
    currSnapshotId: string,
    currHash: string,
    change: DetectedChange,
    textDiff: unknown,
    useAi: boolean,
  ): Promise<string> {
    // Keyed by the previous *snapshot*, not its content: a retry reuses the snapshot and is de-duplicated,
    // while a value that flips back and forth is a new change every time.
    const dedupeKey = createHash('sha256')
      .update([prevSnapshotId, currHash, change.category, change.before ?? '', change.after ?? '', JSON.stringify(change.details.from ?? null), JSON.stringify(change.details.to ?? null)].join('\u0000'))
      .digest('hex');
    const id = randomUUID();
    const template = this.deterministic.explain(change, monitor.name);
    return this.db
      .tx(async (q) => {
        const rows = await q.query<{ id: string }>(
          `INSERT INTO detected_changes (id, monitor_id, user_id, check_run_id, previous_snapshot_id, current_snapshot_id, dedupe_key, category,
             before_text, after_text, details, confidence, importance_score, importance_level, importance_factors, source, text_diff)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           ON CONFLICT (monitor_id, dedupe_key) DO NOTHING RETURNING id`,
          [
            id, monitor.id, monitor.user_id, runId, prevSnapshotId, currSnapshotId, dedupeKey, change.category,
            change.before?.slice(0, 5000) ?? null, change.after?.slice(0, 5000) ?? null, toJson(change.details), change.confidence,
            change.importance.score, change.importance.level, toJson(change.importance.factors), change.source,
            toJson(trimDiff(textDiff)),
          ],
        );
        if (!rows[0]) {
          const existing = await q.query<{ id: string }>(`SELECT id FROM detected_changes WHERE monitor_id = $1 AND dedupe_key = $2`, [monitor.id, dedupeKey]);
          return { id: existing[0]!.id, created: false };
        }
        await q.query(
          `INSERT INTO change_explanations (id, change_id, generator, summary, previous, current, facts, inferences, suggested_action)
           VALUES ($1,$2,'template',$3,$4,$5,$6,$7,$8)`,
          [randomUUID(), id, template.summary, template.previous, template.current, toJson(template.facts), toJson(template.inferences), template.suggestedAction],
        );
        return { id, created: true };
      })
      .then(async ({ id: inserted, created }) => {
        if (created && useAi && this.ai.enabled) {
          // AI prose is best-effort and never blocks the deterministic result that is already saved.
          const ai = await this.ai.explain(change, template, { userId: monitor.user_id, changeId: inserted, monitorName: monitor.name, instructions: monitor.instructions });
          if (ai.generator === 'ai') {
            await this.db.query(
              `UPDATE change_explanations SET generator = 'ai', model = $2, prompt_version = $3, summary = $4, inferences = $5, suggested_action = $6, updated_at = now() WHERE change_id = $1`,
              [inserted, ai.model ?? null, ai.promptVersion ?? null, ai.summary, toJson(ai.inferences), ai.suggestedAction],
            );
          }
        }
        return inserted;
      });
  }

  private async unchanged(monitor: MonitorRow, runId: string, started: number, snapshotId: string, acquired: Acquired, ignored: string[]): Promise<CheckOutcome> {
    await this.finish(monitor, runId, started, 'unchanged', snapshotId, acquired.status, acquired.bytes, 0, false);
    await recordActivity(this.db, {
      userId: monitor.user_id,
      monitorId: monitor.id,
      kind: 'check.succeeded',
      message: `Checked "${monitor.name}": no meaningful change.`,
      data: ignored.length ? { ignored: ignored.slice(0, 5) } : {},
    });
    return { status: 'unchanged', changeIds: [] };
  }

  private async finish(monitor: MonitorRow, runId: string, started: number, status: 'baseline' | 'unchanged' | 'changed', snapshotId: string, httpStatus: number, bytes: number, changeCount: number, changed: boolean) {
    await this.db.tx(async (q) => {
      await q.query(
        `UPDATE monitor_check_runs SET status = $2, finished_at = now(), duration_ms = $3, http_status = $4, byte_size = $5, snapshot_id = $6, change_count = $7 WHERE id = $1`,
        [runId, status, Date.now() - started, httpStatus, bytes, snapshotId, changeCount],
      );
      await q.query(
        `UPDATE monitors SET current_snapshot_id = $2, last_checked_at = now(), last_error = NULL, consecutive_failures = 0,
           health = CASE WHEN $3::boolean THEN 'changed' WHEN EXISTS (SELECT 1 FROM detected_changes WHERE monitor_id = $1 AND status = 'new') THEN 'changed' ELSE 'ok' END,
           last_changed_at = CASE WHEN $3::boolean THEN now() ELSE last_changed_at END, updated_at = now()
         WHERE id = $1`,
        [monitor.id, snapshotId, changed],
      );
    });
  }

  private async fail(monitor: MonitorRow, runId: string, started: number, code: string, message: string, httpStatus: number | null, willRetry: boolean): Promise<CheckOutcome> {
    await this.db.tx(async (q) => {
      await q.query(
        `UPDATE monitor_check_runs SET status = 'failed', finished_at = now(), duration_ms = $2, error_code = $3, error_message = $4, http_status = $5 WHERE id = $1`,
        [runId, Date.now() - started, code, message, httpStatus],
      );
      await q.query(
        `UPDATE monitors SET last_checked_at = now(), last_error = $2, health = $3,
           consecutive_failures = consecutive_failures + $4, updated_at = now() WHERE id = $1`,
        [monitor.id, message, code === 'AUTH_REQUIRED' ? 'auth_required' : willRetry ? 'checking' : 'error', willRetry ? 0 : 1],
      );
    });
    if (!willRetry) {
      await recordActivity(this.db, { userId: monitor.user_id, monitorId: monitor.id, kind: 'check.failed', message: `Check failed for "${monitor.name}": ${message}`, data: { code } });
    }
    return { status: 'failed', changeIds: [], errorCode: code };
  }

  private async loadMonitor(id: string): Promise<MonitorRow | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const rows = await this.db.query<MonitorRow>(
      `SELECT m.*, t.mode, t.fingerprint, t.rendering, r.ignore_selectors, r.notify_min_level, r.keywords, r.ignore_keywords
       FROM monitors m JOIN monitor_targets t ON t.monitor_id = m.id JOIN monitor_rules r ON r.monitor_id = m.id
       WHERE m.id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row) return null;
    if (typeof row.fingerprint === 'string') row.fingerprint = JSON.parse(row.fingerprint);
    return row;
  }

  /**
   * The snapshot to compare with. Null when there is none, or none that can be compared: a page loaded with and without
   * its scripts differs in ways nobody edited. When only the skipped parts were changed in the settings, the stored
   * HTML is read again with the new ones, so they do not show up as removed or added. `reread` then asks for a new snapshot, as the stored text is out of date.
   */
  private async loadPrevious(monitor: MonitorRow, snapshotId: string, rendered: boolean, read: Read): Promise<{ snapshotId: string; content: ExtractedContent; reread?: boolean } | null> {
    const [row] = await this.db.query<{ text: string; data: unknown; storage_key: string; final_url: string; captured_at: string | Date }>(
      `SELECT e.text, e.data, s.storage_key, s.final_url, s.captured_at FROM extracted_content e JOIN monitor_snapshots s ON s.id = e.snapshot_id WHERE e.snapshot_id = $1`,
      [snapshotId],
    );
    if (!row) return null;
    const { rendered: wasRendered, ignoreSelectors, ...data } = (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) as Omit<ExtractedContent, 'text'> & ReadAs;
    if (wasRendered !== undefined && wasRendered !== rendered) return null;
    if (ignoreSelectors && JSON.stringify(ignoreSelectors) !== JSON.stringify(monitor.ignore_selectors)) {
      const html = await this.blobs.get(row.storage_key);
      if (!html) return null;
      const content = read(html.toString('utf8'), row.final_url, new Date(row.captured_at));
      return content.locate.found && content.text ? { snapshotId, content, reread: true } : null;
    }
    return { snapshotId, content: { ...data, text: row.text } };
  }
}

/** Keyword rules look at both versions, so removed text can match too. */
export function matchesKeywords(change: Pick<DetectedChange, 'before' | 'after' | 'details'>, include: string[], exclude: string[]): boolean {
  if (!include.length && !exclude.length) return true;
  const { sentenceBefore, sentenceAfter, contextBefore, contextAfter } = change.details;
  const text = [change.before, change.after, sentenceBefore, sentenceAfter, contextBefore, contextAfter].filter((x) => typeof x === 'string').join(' ').toLowerCase();
  const has = (k: string) => text.includes(k.toLowerCase());
  return (!include.length || include.some(has)) && !exclude.some(has);
}

function isIdentical(a: ExtractedContent, b: ExtractedContent): boolean {
  return a.contentHash === b.contentHash && a.structureHash === b.structureHash && JSON.stringify(a.links) === JSON.stringify(b.links);
}

function trimDiff(diff: unknown): unknown {
  if (!Array.isArray(diff)) return [];
  // Keep changed segments and shorten long unchanged runs so rows stay small.
  return diff.slice(0, 4000).map((s: { op: string; text: string }) =>
    s.op === 'equal' && s.text.length > 400 ? { op: 'equal', text: `${s.text.slice(0, 180)} … ${s.text.slice(-180)}` } : s,
  );
}
