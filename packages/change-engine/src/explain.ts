/**
 * Deterministic, template-based explanations. They state only what was observed, and keep
 * inferences in a separate, explicitly labelled list. An AI explainer may replace the prose,
 * but this is always available as a fallback.
 */
import type { DetectedChange } from './types.js';

export interface Explanation {
  summary: string;
  previous: string | null;
  current: string | null;
  /** Observed facts – derived directly from the two snapshots. */
  facts: string[];
  /** Possible consequences – reasoning, not observation. */
  inferences: string[];
  suggestedAction: string | null;
  generator: 'template' | 'ai';
}

const fmtMoney = (n: unknown, cur: unknown) =>
  typeof n === 'number' ? `${cur ? `${String(cur)} ` : ''}${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : String(n);

const fmtDate = (iso: unknown) => {
  if (typeof iso !== 'string') return String(iso);
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
};

const clip = (s: string | null, n = 240) => (s && s.length > n ? `${s.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : s);

/** The sentence around a value, unless the value is all there is. */
const sentence = (s: unknown, value: string) => (typeof s === 'string' && s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase() !== value.toLowerCase() ? s : null);

const quote = (s: unknown, n = 70) => `“${clip(String(s ?? '').replace(/\s+/g, ' ').trim(), n)}”`;

export function explainChange(change: DetectedChange, monitorName?: string): Explanation {
  const d = change.details;
  const facts: string[] = [];
  const inferences: string[] = [];
  let summary = '';
  let action: string | null = null;
  const where = monitorName ? ` in "${monitorName}"` : '';

  switch (change.category) {
    case 'price_change': {
      const dir = d.currencyChanged ? 'changed' : d.direction === 'decrease' ? 'dropped' : 'increased';
      summary = `Price ${dir} from ${fmtMoney(d.from, d.fromCurrency ?? d.currency)} to ${fmtMoney(d.to, d.currency)}${d.percent !== null && d.percent !== undefined ? ` (${Number(d.percent) > 0 ? '+' : ''}${d.percent}%)` : ''}${where}.`;
      facts.push(`Previous price: ${String(change.before)}.`, `New price: ${String(change.after)}.`);
      if (d.currencyChanged) facts.push('The currency shown also changed.');
      if (d.currencyChanged) {
        action = 'Check which currency you would pay in.';
      } else if (d.direction === 'decrease') {
        inferences.push('This may be a discount or a temporary promotion.');
        action = 'Review the offer if you were waiting for a lower price.';
      } else {
        inferences.push('Buying later may cost more if the trend continues.');
        action = 'Decide whether to buy now or keep watching.';
      }
      break;
    }
    case 'deadline_change':
    case 'schedule_change': {
      const label = change.category === 'deadline_change' ? 'Deadline' : 'Date';
      if (d.kind === 'new_date') {
        summary = `New ${label.toLowerCase()} found: ${fmtDate(d.to)}${where}.`;
        facts.push(`A date that was not there before now appears: ${String(d.toRaw)}.`);
      } else if (d.kind === 'removed_date') {
        summary = `${label} ${fmtDate(d.from)} was removed${where}.`;
        facts.push(`The date ${String(d.fromRaw)} no longer appears.`);
        inferences.push('The date may have been replaced, cancelled or moved elsewhere on the page.');
        action = 'Check the page to see whether the date was moved or cancelled.';
      } else {
        const days = Math.abs(Number(d.deltaDays));
        summary = `${label} moved ${d.direction} by ${days} day${days === 1 ? '' : 's'}: ${fmtDate(d.from)} → ${fmtDate(d.to)}${where}.`;
        facts.push(`Previously: ${fmtDate(d.from)}.`, `Now: ${fmtDate(d.to)}.`);
        if (d.direction === 'earlier') {
          inferences.push('You have less time than before.');
          action = 'Re-plan any work that depended on the old date.';
        } else {
          inferences.push('You may have more time than before.');
        }
      }
      if (typeof d.daysRemaining === 'number' && d.to) {
        facts.push(d.daysRemaining >= 0 ? `${d.daysRemaining} day${d.daysRemaining === 1 ? ' remains' : 's remain'} until ${fmtDate(d.to)}.` : `${fmtDate(d.to)} is already in the past.`);
        if (d.daysRemaining >= 0 && d.daysRemaining <= 7) action = action ?? 'Act soon – the date is less than a week away.';
      }
      if (d.yearInferred) facts.push('The year was not shown on the page and was inferred.');
      break;
    }
    case 'availability_change':
    case 'status_change': {
      const from = (d.from as string[]).join(', ') || 'none shown';
      const to = (d.to as string[]).join(', ') || 'none shown';
      const label = change.category === 'availability_change' ? 'Availability' : 'Status';
      summary = (d.from as string[]).length ? `${label} changed from "${from}" to "${to}"${where}.` : `${label} is now "${to}"${sentence(d.sentenceAfter, to) ? `: ${quote(String(d.sentenceAfter).replace(/[.\s]+$/, ''))}` : ''}${where}.`;
      facts.push(`Previously the content said: ${from}.`, `Now it says: ${to}.`);
      if (/in stock|available|open|accepting/.test(to) && !/unavailable|out of stock|closed/.test(to)) {
        inferences.push('This may be an opportunity that was not available before.');
        action = 'Act now if you were waiting for this.';
      }
      break;
    }
    case 'addition':
      summary = `${d.listing === 'new' ? 'New listing' : 'Added'}: ${quote(change.after)}${where}.`;
      facts.push(`Added: "${clip(change.after)}"`);
      if (d.listing === 'new') inferences.push('This may be a new listing or opportunity.');
      break;
    case 'removal':
      summary = `${d.listing === 'removed' ? 'Listing removed' : 'Removed'}: ${quote(change.before)}${where}.`;
      facts.push(`Removed: "${clip(change.before)}"`);
      if (d.listing === 'removed') inferences.push('A listing may have been filled or withdrawn.');
      break;
    case 'document_update':
      summary = `Documentation ${d.op === 'addition' ? 'gained' : d.op === 'removal' ? 'lost' : 'was updated'}${d.op === 'addition' ? ` ${quote(d.section ?? change.after)}` : d.op === 'removal' ? ` ${quote(d.section ?? change.before)}` : ''}${where}.`;
      if (change.before) facts.push(`Before: "${clip(change.before)}"`);
      if (change.after) facts.push(`After: "${clip(change.after)}"`);
      if (d.breaking) inferences.push('The update mentions a breaking change; dependent code may need changes.'), (action = 'Review the change before upgrading.');
      if (d.deprecation) inferences.push('A feature appears to be deprecated.'), (action = action ?? 'Plan a migration away from the deprecated feature.');
      break;
    case 'policy_update':
      summary = `Policy text changed${where}.`;
      if (change.before) facts.push(`Before: "${clip(change.before)}"`);
      if (change.after) facts.push(`After: "${clip(change.after)}"`);
      inferences.push('Terms that apply to you may have changed.');
      action = 'Read the updated section.';
      break;
    case 'structural_change':
      summary = `The page layout changed but the monitored text did not${where}.`;
      break;
    default:
      if (d.kind === 'number') {
        summary = `${String(change.before)} became ${String(change.after)} in ${quote(d.sentenceAfter ?? d.contextAfter)}${where}.`;
        facts.push(`Context: "${clip(String(d.contextAfter ?? ''), 120)}"`);
      } else if (d.kind === 'more_changes') {
        summary = `${String(d.count)} more changes were found${where}.`;
        facts.push('Much of the page was rewritten. Only the most important changes are listed separately.');
        action = 'Open the page to review it as a whole.';
      } else if (d.kind === 'links') {
        summary = `Links changed${where}.`;
        const added = (d.added as string[]) ?? [];
        const removed = (d.removed as string[]) ?? [];
        if (added.length) facts.push(`Added links: ${added.slice(0, 5).join(', ')}`);
        if (removed.length) facts.push(`Removed links: ${removed.slice(0, 5).join(', ')}`);
      } else {
        summary = `Text changed${where}.`;
        if (change.before) facts.push(`Before: "${clip(change.before)}"`);
        if (change.after) facts.push(`After: "${clip(change.after)}"`);
      }
  }

  if (d.semanticSummary && typeof d.semanticSummary === 'string') inferences.push(`Semantic review: ${d.semanticSummary}`);

  return {
    summary,
    previous: clip(change.before),
    current: clip(change.after),
    facts,
    inferences,
    suggestedAction: action,
    generator: 'template',
  };
}
