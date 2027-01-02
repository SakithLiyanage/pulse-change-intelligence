/** Deterministic extraction of prices, numbers, dates and states from normalized text. */
import type { DateValue, NumberValue, PriceValue } from './types.js';
import { contextWindow } from './text.js';

type Span = [number, number];

function overlaps(spans: Span[], s: number, e: number): boolean {
  return spans.some(([a, b]) => s < b && e > a);
}

/* ----------------------------------------------------------------------------- numbers */

/**
 * Parse a localized number string. Handles "1,299.99", "1.299,99", "1 299", "4500".
 * Returns NaN when it cannot be parsed.
 */
export function parseLocalizedNumber(raw: string): number {
  let s = raw.replace(/[\s\u00A0']/g, '');
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    // "1,299" (thousands) vs "12,5" (decimal)
    const groups = s.split(',');
    const tail = groups[groups.length - 1] ?? '';
    s = groups.length > 1 && tail.length === 3 ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (lastDot >= 0) {
    const groups = s.split('.');
    const tail = groups[groups.length - 1] ?? '';
    if (groups.length > 2 && tail.length === 3) s = s.replace(/\./g, '');
  }
  return Number(s);
}

/* ------------------------------------------------------------------------------ prices */

const CURRENCY_PREFIX =
  '(US\\$|C\\$|A\\$|NZ\\$|S\\$|HK\\$|\\$|€|£|¥|₹|₨|₩|Rs\\.?|LKR|USD|EUR|GBP|INR|JPY|AUD|CAD|SGD|CHF|CNY)';
const CURRENCY_SUFFIX = '(€|£|\\$|USD|EUR|GBP|LKR|INR|JPY|AUD|CAD|SGD|CHF|CNY|zł|kr|Kč)';
// Blocks are separated by line breaks, so a number never continues on the next line ("$49" above "250 reviews").
const AMOUNT = '(\\d{1,3}(?:[,. ]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)';

const PREFIX_RE = new RegExp(`${CURRENCY_PREFIX}\\s?${AMOUNT}(?![\\d])`, 'gi');
const SUFFIX_RE = new RegExp(`(?<![\\d.,])${AMOUNT}\\s?${CURRENCY_SUFFIX}(?![\\p{L}])`, 'giu');

const CURRENCY_CODES: Record<string, string> = {
  $: 'USD', us$: 'USD', c$: 'CAD', a$: 'AUD', nz$: 'NZD', s$: 'SGD', hk$: 'HKD',
  '€': 'EUR', '£': 'GBP', '¥': 'JPY', '₹': 'INR', '₨': 'LKR', '₩': 'KRW',
  rs: 'LKR', 'rs.': 'LKR', zł: 'PLN', kr: 'SEK', kč: 'CZK',
};

function currencyCode(symbol: string): string {
  const key = symbol.toLowerCase();
  return CURRENCY_CODES[key] ?? symbol.toUpperCase();
}

export function extractPrices(text: string, used: Span[] = []): PriceValue[] {
  const out: Array<PriceValue & { index: number }> = [];
  for (const re of [PREFIX_RE, SUFFIX_RE]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const isPrefix = re === PREFIX_RE;
      const symbol = (isPrefix ? m[1] : m[2]) ?? '';
      let amountRaw = (isPrefix ? m[2] : m[1]) ?? '';
      let raw = m[0];
      if (isPrefix && /[$£]$/.test(symbol) && amountRaw.includes(' ')) {
        // "$49 250 reviews": these currencies do not use spaces between thousands.
        const first = amountRaw.slice(0, amountRaw.indexOf(' '));
        raw = raw.slice(0, raw.length - amountRaw.length + first.length);
        amountRaw = first;
      }
      const end = start + raw.length;
      if (overlaps(used, start, end)) continue;
      // "1.299 €" is a thousand and more; "$1.299" is a fuel price.
      const dotThousands = /^\d{1,3}(?:\.\d{3})+$/.test(amountRaw) && (!isPrefix || symbol === '€' || /^eur$/i.test(symbol));
      const amount = parseLocalizedNumber(dotThousands ? amountRaw.replace(/\./g, '') : amountRaw);
      if (!Number.isFinite(amount)) continue;
      used.push([start, end]);
      out.push({
        raw: raw.trim(),
        amount,
        currency: currencyCode(symbol),
        context: contextWindow(text, start, end, 40),
        index: start,
      });
    }
  }
  return out.sort((a, b) => a.index - b.index).map(({ index: _i, ...p }) => p);
}

/* ------------------------------------------------------------------------------- dates */

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';
const YEAR = '(\\d{4})';

const DATE_PATTERNS: Array<{ re: RegExp; parse: (m: RegExpMatchArray, order: DateOrder) => [number | null, number, number] | null }> = [
  {
    // 2027-01-20
    re: /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g,
    parse: (m) => [Number(m[1]), Number(m[2]), Number(m[3])],
  },
  {
    // January 20, 2027 | Jan 20th 2027 | January 20
    re: new RegExp(`\\b${MONTH} +${DAY}(?:,? +${YEAR})?\\b`, 'gi'),
    parse: (m) => [m[3] ? Number(m[3]) : null, monthNum(m[1]), Number(m[2])],
  },
  {
    // 20 January 2027 | 20th of January | 20 Jan, 2027
    re: new RegExp(`\\b${DAY} +(?:of +)?${MONTH}(?:,? +${YEAR})?\\b`, 'gi'),
    parse: (m) => [m[3] ? Number(m[3]) : null, monthNum(m[2]), Number(m[1])],
  },
  {
    // 20/01/2027, 01/20/2027, 20.01.2027
    re: /\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/g,
    parse: (m, order) => {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const y = Number(m[3]);
      if (a > 12 && b <= 12) return [y, b, a];
      if (b > 12 && a <= 12) return [y, a, b];
      return order === 'dmy' ? [y, b, a] : [y, a, b];
    },
  },
];

export type DateOrder = 'mdy' | 'dmy';

function monthNum(name: string | undefined): number {
  const key = (name ?? '').toLowerCase().replace('.', '').slice(0, 4);
  return MONTHS[key] ?? MONTHS[key.slice(0, 3)] ?? 0;
}

function isValidDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1900 || y > 2200) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Extract calendar dates. Dates without a year take the reference year; if that places
 * them more than 60 days before the reference date they are assumed to be next year
 * (so "January 20" read in late December means the coming January).
 */
export function extractDates(
  text: string,
  referenceDate: Date = new Date(),
  used: Span[] = [],
  order: DateOrder = 'mdy',
): DateValue[] {
  const out: Array<DateValue & { index: number }> = [];
  const refYear = referenceDate.getUTCFullYear();
  for (const { re, parse } of DATE_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlaps(used, start, end)) continue;
      const parsed = parse(m, order);
      if (!parsed) continue;
      const [yRaw, mo, d] = parsed;
      let y = yRaw ?? refYear;
      if (yRaw === null && isValidDate(y, mo, d)) {
        const candidate = Date.UTC(y, mo - 1, d);
        if (candidate < referenceDate.getTime() - 60 * 86_400_000) y += 1;
      }
      if (!isValidDate(y, mo, d)) continue;
      used.push([start, end]);
      out.push({
        raw: m[0].trim(),
        iso: `${y}-${pad(mo)}-${pad(d)}`,
        hasYear: yRaw !== null,
        context: contextWindow(text, start, end, 50),
        index: start,
      });
    }
  }
  return out.sort((a, b) => a.index - b.index).map(({ index: _i, ...v }) => v);
}

/* ----------------------------------------------------------------------------- numbers */

const NUMBER_RE = /(?<![\p{L}\d.,])(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?)(\s?%|\s?(?:percent|pts|points|items?|units?|seats?|positions?|openings?|left|remaining|reviews?|ratings?|stars?|kb|mb|gb|tb|ms|days?|hours?|weeks?|months?|years?))?(?![\p{L}\d])/giu;

export function extractNumbers(text: string, used: Span[] = []): NumberValue[] {
  const out: NumberValue[] = [];
  NUMBER_RE.lastIndex = 0;
  for (const m of text.matchAll(NUMBER_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(used, start, end)) continue;
    const value = Number((m[1] ?? '').replace(/,/g, ''));
    if (!Number.isFinite(value)) continue;
    const unitRaw = (m[2] ?? '').trim().toLowerCase();
    const unit = unitRaw === '%' || unitRaw === 'percent' ? '%' : unitRaw || null;
    used.push([start, end]);
    out.push({ raw: m[0].trim(), value, unit, context: contextWindow(text, start, end, 40) });
  }
  return out;
}

/* ------------------------------------------------------------------------------ states */

/** Ordered longest-first so that "out of stock" wins over "stock" and "unavailable" over "available". */
export const AVAILABILITY_STATES = [
  'temporarily out of stock', 'currently unavailable', 'back in stock', 'out of stock', 'only a few left',
  'limited stock', 'low stock', 'in stock', 'sold out', 'pre-order', 'preorder', 'coming soon',
  'discontinued', 'unavailable', 'available',
];
export const STATUS_STATES = [
  'accepting applications', 'applications closed', 'applications open', 'registration closed',
  'registration open', 'no longer accepting', 'in progress', 'under review', 'on hold', 'waitlist',
  'postponed', 'rescheduled', 'cancelled', 'canceled', 'delayed', 'deprecated', 'approved', 'rejected',
  'pending', 'completed', 'expired', 'suspended', 'resolved', 'published', 'filled', 'closed', 'open',
];

const STATE_PATTERNS = [...AVAILABILITY_STATES, ...STATUS_STATES]
  .sort((a, b) => b.length - a.length)
  .map((state) => ({ state, re: new RegExp(`(?<![\\p{L}-])${state.replace(/ /g, '\\s+')}(?![\\p{L}-])`, 'gu') }));

export function extractStates(text: string): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  const used: Span[] = [];
  for (const { state, re } of STATE_PATTERNS) {
    re.lastIndex = 0;
    for (const m of lower.matchAll(re)) {
      const s = m.index ?? 0;
      const e = s + m[0].length;
      if (overlaps(used, s, e)) continue;
      used.push([s, e]);
      if (!found.includes(state)) found.push(state);
    }
  }
  return found.sort();
}

export function isAvailabilityState(state: string): boolean {
  return AVAILABILITY_STATES.includes(state);
}

/* ---------------------------------------------------------------------------- combined */

export function extractValues(text: string, referenceDate?: Date, order: DateOrder = 'mdy') {
  const used: Span[] = [];
  // Order matters: dates first (so "20.01.2027" is not a price), then prices, then plain numbers.
  const dates = extractDates(text, referenceDate, used, order);
  const prices = extractPrices(text, used);
  const numbers = extractNumbers(text, used);
  const states = extractStates(text);
  return { dates, prices, numbers, states };
}
