import type {
  CompareContext,
  CompareResult,
  DetectedChange,
  ExtractOptions,
  ExtractedContent,
  PulsePlugin,
  SemanticComparator,
  Strategy,
  TargetFingerprint,
} from './types.js';
import { PulseEngineError } from './errors.js';
import { extractContent } from './extract.js';
import { compareDeterministic, type RawChange, type ResolvedContext } from './compare.js';
import { DEFAULT_SCORING, maxImportance, scoreChange, type ScoringConfig } from './score.js';
import { diffWords } from './diff.js';
import { explainChange, type Explanation } from './explain.js';
import type { DateOrder } from './values.js';

export interface PulseEngineOptions {
  /** "deterministic" never calls the semantic comparator; "hybrid" calls it only for unexplained wording changes. */
  strategy?: Strategy;
  semantic?: SemanticComparator;
  plugins?: PulsePlugin[];
  scoring?: ScoringConfig;
  /** How to read ambiguous numeric dates like 03/04/2027. Default "mdy". */
  dateOrder?: DateOrder;
  /** Max characters sent to a semantic comparator per side. */
  semanticMaxChars?: number;
}

/** Raw HTML plus how to read it. */
export interface HtmlSnapshot {
  html: string;
  target?: TargetFingerprint;
  baseUrl?: string;
  capturedAt?: Date | string;
  ignoreSelectors?: string[];
}

export type SnapshotInput = ExtractedContent | HtmlSnapshot;

/** The most changes one comparison returns. */
const MAX_CHANGES = 50;

export class PulseEngine {
  private readonly strategy: Strategy;
  private readonly semantic?: SemanticComparator;
  private readonly plugins: PulsePlugin[] = [];
  private readonly scoring: ScoringConfig;
  private readonly dateOrder: DateOrder;
  private readonly semanticMaxChars: number;

  constructor(options: PulseEngineOptions = {}) {
    this.strategy = options.strategy ?? 'deterministic';
    this.semantic = options.semantic;
    this.scoring = options.scoring ?? DEFAULT_SCORING;
    this.dateOrder = options.dateOrder ?? 'mdy';
    this.semanticMaxChars = options.semanticMaxChars ?? 4000;
    for (const p of options.plugins ?? []) this.use(p);
  }

  /** Register a plugin. Names must be unique. */
  use(plugin: PulsePlugin): this {
    if (!plugin?.name) throw new PulseEngineError('Plugin must have a name.', 'INVALID_INPUT');
    if (this.plugins.some((p) => p.name === plugin.name)) {
      throw new PulseEngineError(`Plugin "${plugin.name}" is already registered.`, 'DUPLICATE_PLUGIN');
    }
    this.plugins.push(plugin);
    return this;
  }

  /** Normalize and extract structured content from HTML. */
  extract(html: string, options: ExtractOptions = {}): ExtractedContent {
    if (typeof html !== 'string') throw new PulseEngineError('html must be a string.', 'INVALID_INPUT');
    return extractContent(html, {
      ...options,
      ignoreSelectors: [...(options.ignoreSelectors ?? []), ...this.plugins.flatMap((p) => p.ignoreSelectors ?? [])],
      noiseFilters: this.plugins.flatMap((p) => p.noiseFilters ?? []),
      dateOrder: this.dateOrder,
    });
  }

  /** Compare two snapshots and return classified, scored changes. */
  async compare(input: { previous: SnapshotInput; current: SnapshotInput; context?: CompareContext }): Promise<CompareResult> {
    if (!input || !input.previous || !input.current) {
      throw new PulseEngineError('compare() requires both previous and current snapshots.', 'INVALID_INPUT');
    }
    const ctx: ResolvedContext = {
      ...input.context,
      type: input.context?.type ?? 'general',
      sensitivity: input.context?.sensitivity ?? 'medium',
      importance: input.context?.importance ?? 'normal',
      now: input.context?.now ?? new Date(),
    };
    const previous = this.toExtracted(input.previous);
    const current = this.toExtracted(input.current);

    const det = compareDeterministic(previous, current, ctx, this.plugins.flatMap((p) => p.noiseFilters ?? []));
    const changes: RawChange[] = [...det.changes];
    const ignored = [...det.ignored];

    for (const plugin of this.plugins) {
      for (const comparator of plugin.comparators ?? []) {
        try {
          changes.push(...comparator({ previous, current, context: ctx }));
        } catch (err) {
          ignored.push(`Plugin "${plugin.name}" failed: ${(err as Error).message}`);
        }
      }
    }

    let semanticUsed = false;
    if (this.strategy === 'hybrid' && this.semantic && det.unexplained.length > 0) {
      semanticUsed = true;
      try {
        const judgement = await this.semantic.compare({
          previous: previous.text.slice(0, this.semanticMaxChars),
          current: current.text.slice(0, this.semanticMaxChars),
          context: ctx,
        });
        if (judgement) {
          if (!judgement.meaningChanged && judgement.confidence >= 0.7 && ctx.sensitivity !== 'high') {
            for (const u of det.unexplained) {
              const idx = changes.indexOf(u);
              if (idx >= 0) changes.splice(idx, 1);
            }
            ignored.push('Wording changed but the meaning did not (semantic review).');
          } else if (judgement.meaningChanged) {
            const primary = det.unexplained[0]!;
            if (judgement.category && primary.category === 'modification') primary.category = judgement.category;
            primary.details.semanticSummary = judgement.summary;
            primary.details.semanticConfidence = judgement.confidence;
            primary.source = 'semantic';
          }
        }
      } catch (err) {
        ignored.push(`Semantic comparison unavailable, used deterministic result: ${(err as Error).message}`);
      }
    }

    let scored: DetectedChange[] = changes
      .map((c) => ({ ...c, importance: scoreChange(c, ctx, this.scoring) }))
      .sort((a, b) => b.importance.score - a.importance.score);
    if (scored.length > MAX_CHANGES) {
      // A rewritten page: list the most important changes and count the rest.
      const more: RawChange = {
        category: 'other',
        before: null,
        after: null,
        details: { kind: 'more_changes', count: scored.length - (MAX_CHANGES - 1) },
        confidence: 1,
        source: 'structural',
      };
      scored = [...scored.slice(0, MAX_CHANGES - 1), { ...more, importance: scoreChange(more, ctx, this.scoring) }];
    }

    return {
      changed: scored.length > 0,
      changes: scored,
      importance: maxImportance(scored.map((c) => c.importance)),
      textDiff: previous.contentHash === current.contentHash ? [] : diffWords(previous.text, current.text),
      ignored,
      strategy: this.strategy,
      semanticUsed,
    };
  }

  explain(change: DetectedChange, monitorName?: string): Explanation {
    return explainChange(change, monitorName);
  }

  private toExtracted(s: SnapshotInput): ExtractedContent {
    if ('contentHash' in s && 'blocks' in s) return s;
    if ('html' in s && typeof s.html === 'string') {
      const ref = s.capturedAt ? new Date(s.capturedAt) : undefined;
      return this.extract(s.html, { target: s.target, baseUrl: s.baseUrl, referenceDate: ref, ignoreSelectors: s.ignoreSelectors });
    }
    throw new PulseEngineError('Snapshot must be ExtractedContent or { html }.', 'INVALID_INPUT');
  }
}
