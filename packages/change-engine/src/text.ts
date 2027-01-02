/** Text normalization and volatile-token masking. */

/** Collapse whitespace, normalize unicode forms and typographic punctuation. */
export function normalizeText(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u200C\u200D\uFEFF]/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface MaskResult {
  text: string;
  masked: string[];
}

const VOLATILE_PATTERNS: Array<{ name: string; pattern: RegExp; replacement: string }> = [
  {
    name: 'relative time',
    pattern:
      /\b(?:just now|moments? ago|(?:a|an|\d+)\s+(?:second|sec|minute|min|hour|hr|day)s?\s+ago|updated\s+(?:a|an|\d+)\s+\w+\s+ago)\b/gi,
    replacement: '‹relative-time›',
  },
  {
    name: 'clock time with seconds',
    pattern: /\b\d{1,2}:\d{2}:\d{2}(?:\s?[ap]\.?m\.?)?\b/gi,
    replacement: '‹clock›',
  },
  {
    name: 'long hex token',
    pattern: /\b[0-9a-f]{24,}\b/gi,
    replacement: '‹token›',
  },
  {
    name: 'uuid',
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    replacement: '‹uuid›',
  },
  {
    name: 'view / visitor counter',
    pattern: /\b\d[\d,]*\s+(?:views|viewers|people (?:are )?(?:viewing|watching)|visitors)\b/gi,
    replacement: '‹counter›',
  },
];

/**
 * Replace tokens that change on every load but carry no meaning for the user.
 * Masking is applied to both snapshots before comparison, so a change that is only
 * in these tokens is reported as ignored rather than as a change.
 */
export function maskVolatile(text: string, extraFilters: Array<(t: string) => string> = []): MaskResult {
  const masked: string[] = [];
  let out = text;
  for (const { name, pattern, replacement } of VOLATILE_PATTERNS) {
    out = out.replace(pattern, () => {
      if (!masked.includes(name)) masked.push(name);
      return replacement;
    });
  }
  for (const filter of extraFilters) out = filter(out);
  return { text: out, masked };
}

const TRACKING_PARAMS = /^(?:utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_[a-z]+|_ga|_gl|ref_?|sessionid|sid|session|token|trk|igshid|yclid)$/i;

/** Remove tracking query parameters and fragments from a URL. */
export function canonicalizeUrl(href: string, baseUrl?: string): string {
  try {
    const url = baseUrl ? new URL(href, baseUrl) : new URL(href);
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.toString();
  } catch {
    return href.trim();
  }
}

/** Lower-case word tokens used for similarity. */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+(?:[.,'][\p{L}\p{N}]+)*/gu) ?? [];
}

/** Jaccard similarity of token sets, 0..1. */
export function similarity(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 && tb.size === 0) return 1;
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

/** Text with only letters/digits, for "cosmetic-only" comparisons (case, punctuation, spacing). */
export function cosmeticKey(text: string): string {
  return tokenize(text).join(' ');
}

/** Small, dependency-free 53-bit string hash (cyrb53) rendered as hex. Not cryptographic. */
export function hashString(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

const isLowSurrogate = (text: string, i: number) => i > 0 && i < text.length && /[\uDC00-\uDFFF]/.test(text[i]!);

/** A window of text around [start, end). */
export function contextWindow(text: string, start: number, end: number, radius = 60): string {
  let s = Math.max(0, start - radius);
  let e = Math.min(text.length, end + radius);
  // Never cut an emoji in half: a lone surrogate is not valid text and cannot be stored as JSON.
  if (isLowSurrogate(text, s)) s--;
  if (isLowSurrogate(text, e)) e++;
  return text.slice(s, e).replace(/\s+/g, ' ').trim();
}
