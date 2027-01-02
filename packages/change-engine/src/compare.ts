/** Deterministic comparators: exact, structural, numeric, date, state and block-level text. */
import type {
  ChangeCategory,
  CompareContext,
  ContentBlock,
  DateValue,
  DetectedChange,
  ExtractedContent,
  MonitorType,
  NumberValue,
  PriceValue,
  Sensitivity,
  UserImportance,
} from './types.js';
import { diffSequences } from './diff.js';
import { cosmeticKey, maskVolatile, similarity } from './text.js';
import { extractValues, isAvailabilityState } from './values.js';

export type RawChange = Omit<DetectedChange, 'importance'>;

export interface ResolvedContext extends CompareContext {
  type: MonitorType;
  sensitivity: Sensitivity;
  importance: UserImportance;
  now: Date;
}

export interface DeterministicResult {
  changes: RawChange[];
  ignored: string[];
  /** Modifications that no value-level comparator explained – candidates for semantic review. */
  unexplained: RawChange[];
}

const DEADLINE_WORDS =
  /\b(deadline|due|closes?|closing|closed|until|by|last day|expires?|expiry|expiration|submit|submission|apply|applications?|registration|ends?|ending|cut-?off|before|no later than)\b/i;
const POLICY_WORDS = /\b(privacy|policy|policies|terms|conditions|agreement|gdpr|cookie policy|refund policy)\b/i;
const DEPRECATION_WORDS = /\b(deprecated|deprecation|removed in|no longer supported|end[- ]of[- ]life|sunset)\b/i;
const BREAKING_WORDS = /\b(breaking change|breaking|incompatible|migration required|must migrate)\b/i;
const VERSION_RE = /\bv?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][\w.]+)?\b/;

/**
 * Matching by similarity compares every item with every other. Beyond this many pairs (a rewritten page rather
 * than an edited one) items are reported as removed and added instead.
 */
const MAX_PAIRINGS = 250_000;

/* ----------------------------------------------------------------------------- pairing */

/** Pair two lists: by index when lengths match, otherwise greedily by context similarity. */
function pairValues<T extends { context: string }>(a: T[], b: T[]): { pairs: Array<[T, T]>; onlyA: T[]; onlyB: T[]; byIndex: boolean } {
  if (a.length === b.length) {
    return { pairs: a.map((x, i) => [x, b[i]!] as [T, T]), onlyA: [], onlyB: [], byIndex: true };
  }
  if (a.length * b.length > MAX_PAIRINGS) return { pairs: [], onlyA: a, onlyB: b, byIndex: false };
  const usedB = new Set<number>();
  const pairs: Array<[T, T]> = [];
  const onlyA: T[] = [];
  for (const x of a) {
    let best = -1;
    let bestSim = 0.3;
    b.forEach((y, j) => {
      if (usedB.has(j)) return;
      const s = similarity(x.context, y.context);
      if (s > bestSim) {
        bestSim = s;
        best = j;
      }
    });
    if (best >= 0) {
      usedB.add(best);
      pairs.push([x, b[best]!]);
    } else onlyA.push(x);
  }
  const onlyB = b.filter((_, j) => !usedB.has(j));
  return { pairs, onlyA, onlyB, byIndex: false };
}

/* ------------------------------------------------------------------------------- hunks */

/** Blocks that were replaced in one place: what was there, and what is there now. */
interface Hunk {
  dels: ContentBlock[];
  ins: ContentBlock[];
}

/** Every place where the two versions differ. Blocks that only moved are left out. */
function findHunks(prev: ContentBlock[], curr: ContentBlock[], noiseFilters: NoiseFilters): Hunk[] {
  // Masked like the page as a whole, or a timestamp would count as a change whenever something else changed too.
  const keyed = (blocks: ContentBlock[]) =>
    blocks.map((block) => {
      const masked = maskVolatile(block.text, noiseFilters).text;
      return { block, key: `${cosmeticKey(masked)}\u0000${currencySigns(masked)}` };
    });
  const ops = diffSequences(keyed(prev), keyed(curr), (x, y) => x.key === y.key);

  const inserted = new Map<string, number>();
  for (const { op, item } of ops) if (op === 'insert') inserted.set(item.key, (inserted.get(item.key) ?? 0) + 1);
  const moved = new Map<string, number>();
  for (const { op, item } of ops) {
    const left = (inserted.get(item.key) ?? 0) - (moved.get(item.key) ?? 0);
    if (op === 'delete' && left > 0) moved.set(item.key, (moved.get(item.key) ?? 0) + 1);
  }
  const skip = { delete: new Map(moved), insert: new Map(moved) };

  const hunks: Hunk[] = [];
  let open: Hunk | null = null;
  for (const { op, item } of ops) {
    if (op === 'equal') {
      open = null;
      continue;
    }
    const movedLeft = skip[op].get(item.key) ?? 0;
    if (movedLeft > 0) {
      skip[op].set(item.key, movedLeft - 1);
      continue;
    }
    if (!open) hunks.push((open = { dels: [], ins: [] }));
    (op === 'delete' ? open.dels : open.ins).push(item.block);
  }
  return hunks;
}

const currencySigns = (text: string) => (text.match(/\p{Sc}/gu) ?? []).join('');

/* ------------------------------------------------------------------------------ prices */

interface LabelledPrice extends PriceValue {
  /** The words next to the price, which say what it is the price of. */
  label: string;
}

/**
 * Pairs the prices inside edited blocks. Position alone is not enough: when one product leaves a list and another
 * joins it, every price in between keeps its product but not its position.
 */
function pairPrices(prev: PriceValue[], curr: PriceValue[], hunks: Hunk[], ctx: ResolvedContext): { pairs: Array<[PriceValue, PriceValue]>; certain: Set<PriceValue> } {
  const certain = new Set<PriceValue>();
  if (prev.length === 1 && curr.length === 1) return { pairs: [[prev[0]!, curr[0]!]], certain: certain.add(prev[0]!) };
  const pricesIn = (blocks: ContentBlock[]): LabelledPrice[] =>
    blocks.flatMap((b) => extractValues(b.text, ctx.now).prices.map((p) => ({ ...p, label: b.text.replace(/\S*\d\S*/g, ' ') })));
  const pairs: Array<[PriceValue, PriceValue]> = [];
  const restA: LabelledPrice[] = [];
  const restB: LabelledPrice[] = [];
  for (const h of hunks) {
    const a = pricesIn(h.dels);
    const b = pricesIn(h.ins);
    if (a.length === b.length && (a.length === 1 || a.every((x, i) => similarity(x.label, b[i]!.label) >= 0.5))) {
      a.forEach((x, i) => (pairs.push([x, b[i]!]), certain.add(x)));
    } else {
      restA.push(...a);
      restB.push(...b);
    }
  }
  if (restA.length * restB.length <= MAX_PAIRINGS) {
    const candidates = restA.flatMap((a, i) => restB.map((b, j) => ({ a, b, distance: Math.abs(i - j), s: similarity(a.label, b.label) }))).filter((c) => c.s > 0.3);
    candidates.sort((x, y) => y.s - x.s || x.distance - y.distance);
    const used = new Set<LabelledPrice>();
    for (const { a, b } of candidates) {
      if (used.has(a) || used.has(b)) continue;
      used.add(a).add(b);
      pairs.push([a, b]);
    }
  }
  return { pairs, certain };
}

function comparePrices(prev: PriceValue[], curr: PriceValue[], hunks: Hunk[], ctx: ResolvedContext): RawChange[] {
  if (prev.length === 0 || curr.length === 0) return [];
  const { pairs, certain } = pairPrices(prev, curr, hunks, ctx);
  const out: RawChange[] = [];
  for (const [a, b] of pairs) {
    if (a.amount === b.amount && a.currency === b.currency) continue;
    const delta = round2(b.amount - a.amount);
    const percent = a.amount !== 0 && a.currency === b.currency ? round2((delta / a.amount) * 100) : null;
    out.push({
      category: 'price_change',
      before: a.raw,
      after: b.raw,
      details: {
        from: a.amount,
        to: b.amount,
        currency: b.currency ?? a.currency,
        currencyChanged: a.currency !== b.currency,
        ...(a.currency !== b.currency ? { fromCurrency: a.currency } : {}),
        delta,
        percent,
        direction: a.currency !== b.currency || delta === 0 ? 'unchanged' : delta < 0 ? 'decrease' : 'increase',
        contextBefore: a.context,
        contextAfter: b.context,
      },
      confidence: certain.has(a) ? 0.95 : 0.8,
      source: 'numeric',
    });
  }
  return out;
}

/* ------------------------------------------------------------------------------- dates */

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

function compareDates(prev: DateValue[], curr: DateValue[], ctx: ResolvedContext): RawChange[] {
  const remaining = [...curr];
  const removed: DateValue[] = [];
  for (const d of prev) {
    let idx = remaining.findIndex((c) => c.iso === d.iso);
    // "March 1" is read as next year's once it has passed. The page still says the same day.
    if (idx < 0) idx = remaining.findIndex((c) => !c.hasYear && c.iso.slice(5) === d.iso.slice(5));
    if (idx >= 0) remaining.splice(idx, 1);
    else removed.push(d);
  }
  const added = remaining;
  if (removed.length === 0 && added.length === 0) return [];

  const { pairs, onlyA, onlyB, byIndex } = pairValues(removed, added);
  const isDeadline = (d: DateValue) => DEADLINE_WORDS.test(d.context) || ctx.type === 'deadline';
  const out: RawChange[] = [];

  for (const [a, b] of pairs) {
    const deadline = isDeadline(a) || isDeadline(b);
    const deltaDays = daysBetween(a.iso, b.iso);
    out.push({
      category: deadline ? 'deadline_change' : 'schedule_change',
      before: a.context,
      after: b.context,
      details: {
        from: a.iso,
        to: b.iso,
        fromRaw: a.raw,
        toRaw: b.raw,
        deltaDays,
        direction: deltaDays < 0 ? 'earlier' : 'later',
        daysRemaining: daysBetween(isoDay(ctx.now), b.iso),
        yearInferred: !a.hasYear || !b.hasYear,
      },
      confidence: (byIndex ? 0.9 : 0.75) * (DEADLINE_WORDS.test(a.context + b.context) || !deadline ? 1 : 0.8),
      source: 'date',
    });
  }
  for (const b of onlyB) {
    const deadline = isDeadline(b);
    out.push({
      category: deadline ? 'deadline_change' : 'schedule_change',
      before: null,
      after: b.context,
      details: { from: null, to: b.iso, toRaw: b.raw, kind: 'new_date', daysRemaining: daysBetween(isoDay(ctx.now), b.iso), yearInferred: !b.hasYear },
      confidence: 0.7,
      source: 'date',
    });
  }
  for (const a of onlyA) {
    out.push({
      category: isDeadline(a) ? 'deadline_change' : 'schedule_change',
      before: a.context,
      after: null,
      details: { from: a.iso, to: null, fromRaw: a.raw, kind: 'removed_date' },
      confidence: 0.7,
      source: 'date',
    });
  }
  return out;
}

/* ----------------------------------------------------------------------------- numbers */

function compareNumbers(prev: NumberValue[], curr: NumberValue[]): RawChange[] {
  // Unstructured pages contain many incidental numbers; only compare when the shape is stable.
  if (prev.length === 0 || prev.length !== curr.length || prev.length > 40) return [];
  const out: RawChange[] = [];
  prev.forEach((a, i) => {
    const b = curr[i]!;
    if (a.value === b.value || a.unit !== b.unit) return;
    const delta = round2(b.value - a.value);
    out.push({
      category: 'modification',
      before: a.raw,
      after: b.raw,
      details: {
        kind: 'number',
        from: a.value,
        to: b.value,
        unit: b.unit,
        delta,
        percent: a.value !== 0 ? round2((delta / a.value) * 100) : null,
        direction: delta < 0 ? 'decrease' : 'increase',
        contextBefore: a.context,
        contextAfter: b.context,
      },
      confidence: 0.85,
      source: 'numeric',
    });
  });
  return out;
}

/* ------------------------------------------------------------------------------ states */

function compareStates(prev: string[], curr: string[]): RawChange[] {
  const out: RawChange[] = [];
  for (const availability of [true, false]) {
    const a = prev.filter((s) => isAvailabilityState(s) === availability);
    const b = curr.filter((s) => isAvailabilityState(s) === availability);
    const removed = a.filter((s) => !b.includes(s));
    const added = b.filter((s) => !a.includes(s));
    if (removed.length === 0 && added.length === 0) continue;
    out.push({
      category: availability ? 'availability_change' : 'status_change',
      before: a.join(', ') || null,
      after: b.join(', ') || null,
      details: { from: a, to: b, added, removed },
      confidence: removed.length && added.length ? 0.85 : 0.7,
      source: 'state',
    });
  }
  return out;
}

/* ------------------------------------------------------------------------------ blocks */

interface BlockChange extends RawChange {
  similarity?: number;
}

const isListed = (b: ContentBlock | undefined) => b?.kind === 'list_item' || b?.kind === 'table_row';

/**
 * Joins a heading with the text under it, so a new section is one piece of news instead of one per paragraph.
 * List items stay separate, because each can be a listing or product of its own. Documentation has no such lists.
 */
function sections(blocks: ContentBlock[], include: (i: number) => boolean, ctx: ResolvedContext): Array<{ text: string; details: Record<string, unknown> }> {
  const out: Array<{ text: string; details: Record<string, unknown> }> = [];
  for (let i = 0; i < blocks.length; i++) {
    if (!include(i)) continue;
    const first = blocks[i]!;
    const lines = [first.text];
    if (first.kind === 'heading') {
      while (i + 1 < blocks.length && include(i + 1) && blocks[i + 1]!.kind !== 'heading' && (ctx.type === 'documentation' || !isListed(blocks[i + 1]))) lines.push(blocks[++i]!.text);
    }
    const details: Record<string, unknown> = { blockKind: first.kind };
    if (lines.length > 1) details.section = first.text;
    else if (first.kind === 'heading' && isListed(blocks[i + 1])) details.listHeading = true;
    out.push({ text: lines.join('\n'), details });
  }
  return out;
}

type NoiseFilters = Array<(text: string) => string>;

function compareBlocks(hunks: Hunk[], ctx: ResolvedContext): BlockChange[] {
  const out: BlockChange[] = [];
  for (const { dels, ins } of hunks) {
    const usedIns = new Set<number>();
    const gone = new Set<number>();
    const canPair = dels.length * ins.length <= MAX_PAIRINGS;
    dels.forEach((d, i) => {
      let best = -1;
      let bestSim = 0.35;
      if (canPair) ins.forEach((x, j) => {
        if (usedIns.has(j)) return;
        const s = similarity(d.text, x.text);
        if (s > bestSim) {
          bestSim = s;
          best = j;
        }
      });
      if (best >= 0) {
        usedIns.add(best);
        out.push({
          category: 'modification',
          before: d.text,
          after: ins[best]!.text,
          details: { blockKind: d.kind },
          confidence: 0.9,
          source: 'exact',
          similarity: bestSim,
        });
      } else gone.add(i);
    });
    for (const s of sections(dels, (i) => gone.has(i), ctx)) out.push({ category: 'removal', before: s.text, after: null, details: s.details, confidence: 0.9, source: 'exact' });
    // Unpaired single delete + single insert in the same position is still a modification (heavily reworded).
    const leftoverIns = ins.filter((_, j) => !usedIns.has(j));
    const lastRemovalIdx = out.length - 1;
    const last = out[lastRemovalIdx];
    if (dels.length === 1 && ins.length === 1 && leftoverIns.length === 1 && last?.category === 'removal') {
      out[lastRemovalIdx] = {
        category: 'modification',
        before: last.before,
        after: leftoverIns[0]!.text,
        details: { blockKind: dels[0]!.kind, reworded: true },
        confidence: 0.75,
        source: 'exact',
        similarity: similarity(last.before ?? '', leftoverIns[0]!.text),
      };
    } else {
      for (const s of sections(ins, (j) => !usedIns.has(j), ctx)) out.push({ category: 'addition', before: null, after: s.text, details: s.details, confidence: 0.9, source: 'exact' });
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------- refining */

function refineTextCategory(change: BlockChange, ctx: ResolvedContext): void {
  const text = `${change.before ?? ''} ${change.after ?? ''}`;
  const op = change.category;
  if (ctx.type === 'documentation') {
    change.category = 'document_update';
    change.details.op = op;
    change.details.deprecation = DEPRECATION_WORDS.test(change.after ?? '') && !DEPRECATION_WORDS.test(change.before ?? '');
    change.details.breaking = BREAKING_WORDS.test(change.after ?? '') && !BREAKING_WORDS.test(change.before ?? '');
    const vb = change.before?.match(VERSION_RE)?.[0];
    const va = change.after?.match(VERSION_RE)?.[0];
    if (va && va !== vb) change.details.version = { from: vb ?? null, to: va };
  } else if (ctx.type === 'research' && op === 'modification') {
    change.category = 'document_update';
    change.details.op = op;
  } else if (ctx.type === 'job' && !change.details.listHeading) {
    change.details.listing = op === 'addition' ? 'new' : op === 'removal' ? 'removed' : 'changed';
  } else if (POLICY_WORDS.test(text) && op === 'modification') {
    change.category = 'policy_update';
    change.details.op = op;
  }
}

/**
 * If a text modification's only difference is the value(s) a value comparator already reported,
 * fold it into that value change (giving the value change full-sentence context) and drop it.
 */
function foldIntoValueChanges(blocks: BlockChange[], values: RawChange[], ctx: ResolvedContext): { blocks: BlockChange[]; values: RawChange[] } {
  if (blocks.length * values.length > MAX_PAIRINGS) return { blocks, values };
  const remaining: BlockChange[] = [];
  const droppedValues = new Set<RawChange>();
  for (const block of blocks) {
    if (block.category !== 'modification' || !block.before || !block.after) {
      remaining.push(block);
      continue;
    }
    const related = values.filter((v) => !(v.source === 'state' && v.details.sentenceAfter !== undefined) && (mentions(block.before!, v, 'from') || mentions(block.after!, v, 'to')));
    if (related.length === 0) {
      remaining.push(block);
      continue;
    }
    // Is the block's difference fully explained by the related values?
    let a = block.before;
    let b = block.after;
    for (const v of related) {
      a = without(a, v, 'from');
      b = without(b, v, 'to');
    }
    const fullyExplained = cosmeticKey(a) === cosmeticKey(b);
    // Dates, states and prices are meaningful on their own: they absorb the sentence edit.
    // Incidental numbers only absorb it when they are the whole story.
    // Neither does a state in a rewritten paragraph of documentation, where the rewrite is the news.
    const detail = (v: RawChange) => (v.source === 'numeric' && v.category !== 'price_change') || (v.source === 'state' && ENTRY_TYPES.includes(ctx.type));
    const absorbing = related.filter((v) => !detail(v) || fullyExplained);
    if (absorbing.length === 0) {
      for (const v of related) droppedValues.add(v);
      block.details.values = related.filter((v) => v.source === 'numeric').map((v) => ({ from: v.details.from, to: v.details.to, unit: v.details.unit ?? null }));
      remaining.push(block);
      continue;
    }
    for (const v of absorbing) {
      v.details.sentenceBefore = block.before;
      v.details.sentenceAfter = block.after;
      if (v.source === 'date' || v.source === 'state') {
        v.before = block.before;
        v.after = block.after;
      }
      if (!fullyExplained) v.details.reworded = true;
    }
    for (const v of related) if (!absorbing.includes(v)) droppedValues.add(v);
  }
  return { blocks: remaining, values: values.filter((v) => !droppedValues.has(v)) };
}

/** How a value was written on one side of the comparison. */
function writtenAs(v: RawChange, side: 'from' | 'to'): string[] {
  if (v.source === 'state') return (side === 'from' ? v.details.removed : v.details.added) as string[];
  const raw = v.details[`${side}Raw`] ?? (v.source === 'date' ? null : side === 'from' ? v.before : v.after);
  return raw ? [String(raw)] : [];
}
/** States are kept in lower case, everything else exactly as written. */
const find = (raw: string) => new RegExp(`(?<![\\p{L}\\p{N}])${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'giu');
const mentions = (text: string, v: RawChange, side: 'from' | 'to') => writtenAs(v, side).some((raw) => find(raw).test(text));
const without = (text: string, v: RawChange, side: 'from' | 'to') => writtenAs(v, side).reduce((t, raw) => t.replace(find(raw), ' ‹v› '), text);

/** Monitors where a new or removed entry is the news, and a date or state inside it is a detail. */
const ENTRY_TYPES: MonitorType[] = ['job', 'documentation', 'research'];

/**
 * A new sentence that holds a new date, price or state would otherwise be reported twice: once as a sentence and once
 * as a value. Keeps whichever says more and gives it the whole sentence. Same for removed sentences.
 */
function foldAddedAndRemoved(blocks: BlockChange[], values: RawChange[], ctx: ResolvedContext): { blocks: BlockChange[]; values: RawChange[] } {
  if (blocks.length * values.length > MAX_PAIRINGS) return { blocks, values };
  const dropped = new Set<RawChange>();
  const taken = new Set<string>();
  const remaining = blocks.filter((block) => {
    if (block.category !== 'addition' && block.category !== 'removal') return true;
    const side = block.category === 'addition' ? 'to' : 'from';
    const text = (side === 'to' ? block.after : block.before)!;
    const found = values.filter((v) => !(v.source === 'numeric' && v.category === 'modification') && !dropped.has(v) && !taken.has(`${side}${values.indexOf(v)}`) && mentions(text, v, side));
    if (found.length === 0) return true;
    // One side only: the value is new (or gone) together with this text, not moved from elsewhere.
    const oneSided = (v: RawChange) => (v.source === 'state' ? writtenAs(v, side === 'to' ? 'from' : 'to').length === 0 : v.source === 'date' && writtenAs(v, side === 'to' ? 'from' : 'to').length === 0);
    if (ENTRY_TYPES.includes(ctx.type) && found.every(oneSided)) {
      const date = found.find((v) => v.source === 'date');
      if (date && side === 'to') block.details.date = { iso: date.details.to, daysRemaining: date.details.daysRemaining };
      for (const v of found) dropped.add(v);
      return true;
    }
    // A price says nothing about the rest of a longer sentence, such as the name of a new product.
    const strong = found.filter((v) => v.category !== 'price_change' || cosmeticKey(without(text, v, side)).split(' ').length <= 3);
    const states = strong.filter((v) => v.source === 'state');
    const main = strong.filter((v) => v.source !== 'state');
    const keepers = main.length ? main : states;
    if (keepers.length === 0) return true;
    // The sentence is shown with its date or price, so a state inside it needs no alert of its own.
    if (main.length) for (const v of states) if (oneSided(v)) dropped.add(v);
    for (const v of keepers) {
      taken.add(`${side}${values.indexOf(v)}`);
      v.details[side === 'to' ? 'sentenceAfter' : 'sentenceBefore'] = text;
      if (v.category === 'price_change') continue;
      if (side === 'to') v.after = text;
      else v.before = text;
    }
    return false;
  });
  return { blocks: remaining, values: values.filter((v) => !dropped.has(v)) };
}

/* -------------------------------------------------------------------------------- main */

export function compareDeterministic(prev: ExtractedContent, curr: ExtractedContent, ctx: ResolvedContext, noiseFilters: NoiseFilters = []): DeterministicResult {
  const ignored: string[] = [];

  if (prev.contentHash === curr.contentHash) {
    if (prev.text !== curr.text) ignored.push('Only volatile tokens changed (timestamps, counters or tracking ids).');
    const changes: RawChange[] = [];
    if (prev.structureHash !== curr.structureHash) {
      if (ctx.sensitivity === 'high') {
        changes.push({
          category: 'structural_change',
          before: null,
          after: null,
          details: { note: 'Page structure changed while its text stayed the same.' },
          confidence: 0.9,
          source: 'structural',
        });
      } else ignored.push('Markup or layout changed without any change to the text.');
    } else if (prev.text === curr.text) {
      // identical – nothing to report (classes, ids and attributes are not part of the comparison)
    }
    const linkChange = compareLinks(prev, curr);
    if (linkChange) {
      if (ctx.sensitivity === 'high') changes.push(linkChange);
      else ignored.push('Link targets changed without visible text changes.');
    }
    return { changes, ignored, unexplained: [] };
  }

  if (cosmeticKey(prev.comparableText) === cosmeticKey(curr.comparableText) && currencySigns(prev.comparableText) === currencySigns(curr.comparableText)) {
    if (ctx.sensitivity !== 'high') {
      ignored.push('Only formatting, punctuation or letter case changed.');
      return { changes: [], ignored, unexplained: [] };
    }
    return {
      changes: [{ category: 'modification', before: prev.text, after: curr.text, details: { cosmetic: true }, confidence: 0.95, source: 'exact' }],
      ignored,
      unexplained: [],
    };
  }

  const hunks = findHunks(prev.blocks, curr.blocks, noiseFilters);
  let valueChanges: RawChange[] = [
    ...comparePrices(prev.prices, curr.prices, hunks, ctx),
    ...compareDates(prev.dates, curr.dates, ctx),
    ...compareNumbers(prev.numbers, curr.numbers),
    ...compareStates(prev.states, curr.states),
  ];

  const edits = foldIntoValueChanges(compareBlocks(hunks, ctx), valueChanges, ctx);
  const folded = foldAddedAndRemoved(edits.blocks, edits.values, ctx);
  const blockChanges = folded.blocks;
  // Every number is part of some sentence. If no sentence pair backs a number change up, two unrelated numbers were
  // matched by position (say, one from a removed sentence and one from a new one).
  valueChanges = folded.values.filter((v) => v.category !== 'modification' || v.source !== 'numeric' || v.details.sentenceAfter !== undefined);
  for (const b of blockChanges) refineTextCategory(b, ctx);

  // Sensitivity filtering of text-level changes.
  const kept: BlockChange[] = [];
  for (const b of blockChanges) {
    const isMinorEdit = b.category !== 'addition' && b.category !== 'removal' && (b.similarity ?? 0) >= 0.8;
    if (ctx.sensitivity === 'low' && isMinorEdit) {
      ignored.push(`Minor wording edit ignored at low sensitivity: "${truncate(b.after ?? '', 80)}"`);
      continue;
    }
    kept.push(b);
  }

  const keptChanges = kept.map(stripSimilarity);
  const changes: RawChange[] = [...valueChanges, ...keptChanges];
  if (changes.length === 0 && hunks.length === 0 && ctx.sensitivity !== 'high') {
    ignored.push('The same content was only put in a different order.');
  } else if (changes.length === 0) {
    // Text hash changed but nothing survived: e.g. a block moved.
    changes.push({
      category: 'modification',
      before: null,
      after: null,
      details: { note: 'Content was reordered.' },
      confidence: 0.6,
      source: 'exact',
    });
  }
  const unexplained = keptChanges.filter((b) => b.category === 'modification' || b.category === 'document_update' || b.category === 'policy_update');
  return { changes, ignored, unexplained };
}

function compareLinks(prev: ExtractedContent, curr: ExtractedContent): RawChange | null {
  const a = new Set(prev.links.map((l) => l.href));
  const b = new Set(curr.links.map((l) => l.href));
  const added = [...b].filter((x) => !a.has(x));
  const removed = [...a].filter((x) => !b.has(x));
  if (!added.length && !removed.length) return null;
  return { category: 'modification', before: null, after: null, details: { kind: 'links', added, removed }, confidence: 0.9, source: 'structural' };
}

function stripSimilarity(b: BlockChange): RawChange {
  const { similarity: s, ...rest } = b;
  if (s !== undefined) rest.details = { ...rest.details, similarity: round2(s) };
  return rest;
}

export function categoryLabel(c: ChangeCategory): string {
  return c.replace(/_/g, ' ').replace(/^\w/, (m) => m.toUpperCase());
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
