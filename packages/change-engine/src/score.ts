/** Configurable importance scoring. Importance is separate from classification confidence. */
import type { ChangeCategory, DetectedChange, ImportanceAssessment, ImportanceLevel, MonitorType, UserImportance } from './types.js';

export interface ScoringConfig {
  base: Record<ChangeCategory, number>;
  userMultiplier: Record<UserImportance, number>;
  /** Category that a monitor type is "about"; matching changes get a bonus. */
  focus: Partial<Record<MonitorType, ChangeCategory[]>>;
  thresholds: { low: number; medium: number; high: number; critical: number };
}

export const DEFAULT_SCORING: ScoringConfig = {
  base: {
    deadline_change: 60,
    availability_change: 55,
    status_change: 50,
    price_change: 45,
    policy_update: 45,
    schedule_change: 45,
    document_update: 35,
    removal: 35,
    addition: 30,
    modification: 28,
    other: 20,
    structural_change: 5,
  },
  userMultiplier: { low: 0.7, normal: 1, high: 1.25, critical: 1.5 },
  focus: {
    price: ['price_change', 'availability_change'],
    deadline: ['deadline_change', 'schedule_change', 'status_change'],
    job: ['addition', 'removal', 'status_change'],
    documentation: ['document_update'],
    research: ['addition', 'document_update'],
  },
  thresholds: { low: 20, medium: 40, high: 60, critical: 80 },
};

export function levelFor(score: number, t = DEFAULT_SCORING.thresholds): ImportanceLevel {
  if (score >= t.critical) return 'critical';
  if (score >= t.high) return 'high';
  if (score >= t.medium) return 'medium';
  if (score >= t.low) return 'low';
  return 'informational';
}

export function scoreChange(
  change: Omit<DetectedChange, 'importance'>,
  ctx: { type: MonitorType; importance: UserImportance; now: Date },
  config: ScoringConfig = DEFAULT_SCORING,
): ImportanceAssessment {
  const factors: string[] = [];
  let score = config.base[change.category] ?? config.base.other;
  factors.push(`${change.category.replace(/_/g, ' ')} (base ${score})`);
  const d = change.details;

  if (change.category === 'price_change') {
    const pct = Math.abs(Number(d.percent));
    // No percentage: the currency changed, or the price was zero before.
    if (d.percent === null || d.percent === undefined) (score += 10), factors.push(d.currencyChanged ? 'currency changed' : 'was free before');
    else if (pct >= 20) (score += 20), factors.push(`large price move (${pct}%)`);
    else if (pct >= 10) (score += 12), factors.push(`notable price move (${pct}%)`);
    else if (pct >= 5) (score += 6), factors.push(`moderate price move (${pct}%)`);
    else if (pct < 1) (score -= 15), factors.push(`tiny price move (${pct}%)`);
    if (d.direction === 'decrease') (score += 5), factors.push('price dropped');
  }

  if (change.category === 'deadline_change' || change.category === 'schedule_change') {
    if (d.direction === 'earlier') (score += 10), factors.push('date moved earlier');
    const delta = Math.abs(Number(d.deltaDays ?? 0));
    if (delta >= 7) (score += 5), factors.push(`moved by ${delta} days`);
    const remaining = d.daysRemaining;
    if (typeof remaining === 'number') {
      if (remaining < 0) (score -= 15), factors.push('new date is in the past');
      else if (remaining <= 3) (score += 15), factors.push(`${remaining} day${remaining === 1 ? '' : 's'} remaining`);
      else if (remaining <= 14) (score += 8), factors.push(`${remaining} days remaining`);
    }
    if (d.kind === 'new_date') (score += 3), factors.push('new date announced');
  }

  if (change.category === 'availability_change') {
    const to = (d.to as string[] | undefined) ?? [];
    if (to.some((s) => /in stock|available|back in stock/.test(s) && !/unavailable/.test(s))) (score += 8), factors.push('became available');
    if (to.some((s) => /out of stock|sold out|unavailable|discontinued/.test(s))) (score += 5), factors.push('became unavailable');
  }

  if (change.category === 'document_update') {
    if (d.breaking) (score += 25), factors.push('mentions a breaking change');
    if (d.deprecation) (score += 15), factors.push('mentions a deprecation');
    if (d.version) (score += 8), factors.push('version changed');
  }

  if (change.category === 'modification' && typeof d.similarity === 'number') {
    const bump = Math.round((1 - d.similarity) * 15);
    if (bump) (score += bump), factors.push(`wording changed by ~${Math.round((1 - d.similarity) * 100)}%`);
  }

  const entryDate = d.date as { daysRemaining?: number } | undefined;
  if (entryDate && (entryDate.daysRemaining ?? -1) >= 0) (score += 15), factors.push('mentions an upcoming date');

  if (config.focus[ctx.type]?.includes(change.category)) (score += 5), factors.push(`matches ${ctx.type} monitor focus`);

  const mult = config.userMultiplier[ctx.importance];
  if (mult !== 1) factors.push(`user importance "${ctx.importance}" ×${mult}`);
  score = Math.max(0, Math.min(100, Math.round(score * mult)));
  return { score, level: levelFor(score, config.thresholds), factors };
}

export function maxImportance(list: ImportanceAssessment[]): ImportanceAssessment {
  return list.reduce<ImportanceAssessment>((best, x) => (x.score > best.score ? x : best), {
    score: 0,
    level: 'informational',
    factors: [],
  });
}
