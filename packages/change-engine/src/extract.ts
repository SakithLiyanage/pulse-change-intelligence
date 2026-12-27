/** HTML → ExtractedContent: cleaning, target location and structured extraction. */
import type { CheerioAPI, Cheerio } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type {
  BlockKind,
  ContentBlock,
  ExtractOptions,
  ExtractedContent,
  LinkValue,
  LocateResult,
  TargetFingerprint,
} from './types.js';
import { parseHtml } from './parse.js';
import { canonicalizeUrl, hashString, maskVolatile, normalizeText, similarity } from './text.js';
import { extractValues, type DateOrder } from './values.js';

/** Elements that never carry user-meaningful text. */
const ALWAYS_STRIP = 'script, style, noscript, template, iframe, svg, canvas, object, embed, link, meta, input[type=hidden]';

/** Common advertising / consent containers. Kept conservative to avoid removing real content. */
export const AD_SELECTORS = [
  'ins.adsbygoogle',
  '[id^="google_ads"]',
  '[id^="div-gpt-ad"]',
  '[data-ad]',
  '[data-ad-slot]',
  '[data-ad-unit]',
  '[class~="ad"]',
  '[class~="ads"]',
  '[class^="ad-"]',
  '[class*=" ad-"]',
  '[class*="advert"]',
  '[id^="ad-"]',
  '[id*="advert"]',
  '[aria-label="Advertisement"]',
  '[aria-label="advertisement"]',
  '[class*="sponsored"]',
  '[id*="cookie-banner"]',
  '[class*="cookie-banner"]',
  '[class*="cookie-consent"]',
].join(', ');

/** Page chrome stripped only in full-page mode. */
const PAGE_CHROME = 'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [role="search"]';

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li',
  'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'thead', 'tfoot', 'tr', 'ul',
  'caption', 'br', 'td', 'th', 'body', 'html', 'label', 'legend', 'option', 'select',
]);

export interface InternalExtractOptions extends ExtractOptions {
  dateOrder?: DateOrder;
  noiseFilters?: Array<(text: string) => string>;
}

/* ------------------------------------------------------------------------------ public */

export function extractContent(html: string, options: InternalExtractOptions = {}): ExtractedContent {
  const $ = parseHtml(html);
  const metadata = readMetadata($);
  const title = normalizeText($('title').first().text()) || null;

  $(ALWAYS_STRIP).remove();
  $('[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"]').remove();
  $(AD_SELECTORS).remove();
  for (const sel of options.ignoreSelectors ?? []) {
    try {
      $(sel).remove();
    } catch {
      /* invalid user selector – ignored, reported by the caller's validation */
    }
  }

  let root: Cheerio<AnyNode>;
  let locate: Omit<LocateResult, 'html'>;
  if (options.target && hasSignals(options.target)) {
    const located = locateElement($, options.target);
    if (located.element) {
      root = $(located.element);
      locate = { found: true, strategy: located.strategy, confidence: located.confidence };
    } else {
      root = $('body').length ? $('body') : $.root();
      locate = { found: false, strategy: 'none', confidence: 0 };
    }
  } else {
    $(PAGE_CHROME).remove();
    const main = $('main, [role="main"]').first();
    root = main.length ? main : $('body').length ? $('body') : $.root();
    locate = { found: true, strategy: 'full_page', confidence: 1 };
  }

  const blocks = collectBlocks($, root);
  const text = normalizeText(blocks.map((b) => b.text).join('\n'));
  const { text: comparableText } = maskVolatile(text, options.noiseFilters);
  const values = extractValues(text, options.referenceDate, options.dateOrder);

  return {
    text,
    comparableText,
    blocks,
    headings: blocks.filter((b) => b.kind === 'heading').map((b) => b.text),
    ...values,
    links: collectLinks($, root, options.baseUrl),
    tables: collectTables($, root),
    structureHash: hashString(structureSignature($, root)),
    contentHash: hashString(comparableText),
    title,
    metadata,
    locate,
  };
}

/** Locate the fingerprinted element and return its outer HTML (used by workers to store a focused snapshot). */
export function locateTarget(html: string, target: TargetFingerprint): LocateResult {
  const $ = parseHtml(html);
  $('script, style, noscript, template').remove();
  const located = locateElement($, target);
  if (!located.element) return { found: false, html: '', strategy: 'none', confidence: 0 };
  return {
    found: true,
    html: $.html(located.element) ?? '',
    strategy: located.strategy,
    confidence: located.confidence,
  };
}

/* ------------------------------------------------------------------------------ locate */

function hasSignals(t: TargetFingerprint): boolean {
  return Boolean(t.selector || t.domPath || t.id || t.textSample || (t.attributes && Object.keys(t.attributes).length));
}

export function cssEscape(value: string): string {
  return value.replace(/(^-?\d)|[^a-zA-Z0-9_\-\u00A0-\uFFFF]/g, (ch, lead: string | undefined) =>
    lead ? `\\3${lead.slice(-1)} ` : `\\${ch}`,
  );
}

interface Candidate {
  element: Element | null;
  strategy: LocateResult['strategy'];
  confidence: number;
}

function elementText($: CheerioAPI, el: Element): string {
  return normalizeText($(el).text()).slice(0, 600);
}

function locateElement($: CheerioAPI, t: TargetFingerprint): Candidate {
  const all = $('body *').toArray().filter((n): n is Element => n.type === 'tag');
  const order = new Map<Element, number>();
  all.forEach((el, i) => order.set(el, i));
  const headings = all.filter((el) => HEADING_TAGS.has(el.tagName));

  const headingText = new Map<Element, string>();

  const nearestHeading = (el: Element): string => {
    // Binary search for the last heading before el, then skip headings that contain it.
    const idx = order.get(el) ?? -1;
    let lo = 0;
    let hi = headings.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (order.get(headings[mid]!)! < idx) lo = mid + 1;
      else hi = mid;
    }
    const ancestors = new Set<unknown>();
    for (let p = el.parent; p; p = p.parent) ancestors.add(p);
    let i = lo - 1;
    while (i >= 0 && ancestors.has(headings[i])) i--;
    const best = headings[i];
    if (!best) return '';
    let text = headingText.get(best);
    if (text === undefined) headingText.set(best, (text = normalizeText($(best).text())));
    return text;
  };

  const score = (el: Element): number => {
    let s = 0;
    let w = 0;
    if (t.textSample) {
      s += 0.5 * similarity(t.textSample, elementText($, el));
      w += 0.5;
    }
    if (t.headingContext) {
      s += 0.2 * similarity(t.headingContext, nearestHeading(el));
      w += 0.2;
    }
    if (t.stableClasses?.length) {
      const cls = new Set(($(el).attr('class') ?? '').split(/\s+/));
      s += 0.15 * (t.stableClasses.filter((c) => cls.has(c)).length / t.stableClasses.length);
      w += 0.15;
    }
    if (t.attributes && Object.keys(t.attributes).length) {
      const entries = Object.entries(t.attributes);
      s += 0.15 * (entries.filter(([k, v]) => $(el).attr(k) === v).length / entries.length);
      w += 0.15;
    }
    if (t.tag) {
      s += el.tagName === t.tag.toLowerCase() ? 0.1 : 0;
      w += 0.1;
    }
    return w ? s / w : 0;
  };

  const pick = (els: Element[], strategy: Candidate['strategy'], base: number): Candidate | null => {
    if (els.length === 0) return null;
    if (els.length === 1) return { element: els[0]!, strategy, confidence: base };
    const ranked = els.map((el) => ({ el, s: score(el) })).sort((a, b) => b.s - a.s);
    return { element: ranked[0]!.el, strategy, confidence: base * 0.8 };
  };

  const tryQuery = (sel: string): Element[] => {
    try {
      return $(sel).toArray().filter((n): n is Element => n.type === 'tag');
    } catch {
      return [];
    }
  };

  const direct: Array<Candidate | null> = [];
  if (t.id && !/\d{4,}|[0-9a-f]{8,}/i.test(t.id)) direct.push(pick(tryQuery(`#${cssEscape(t.id)}`), 'id', 0.95));
  if (t.selector) direct.push(pick(tryQuery(t.selector), 'selector', 0.9));
  if (t.domPath) {
    const el = resolveDomPath($, t.domPath);
    direct.push(el ? { element: el, strategy: 'dom_path', confidence: 0.75 } : null);
  }
  if (t.attributes && Object.keys(t.attributes).length) {
    const sel =
      (t.tag ?? '') +
      Object.entries(t.attributes)
        .map(([k, v]) => `[${cssEscape(k)}="${v.replace(/"/g, '\\"')}"]`)
        .join('');
    direct.push(pick(tryQuery(sel), 'attributes', 0.85));
  }

  // Fuzzy: best-scoring element among same-tag candidates (or all elements).
  const pool = t.tag ? all.filter((el) => el.tagName === t.tag!.toLowerCase()) : all;
  let fuzzy: Candidate | null = null;
  if (t.textSample || t.headingContext) {
    let bestEl: Element | null = null;
    let bestScore = 0;
    for (const el of pool.length ? pool : all) {
      const s = score(el);
      if (s > bestScore) {
        bestScore = s;
        bestEl = el;
      }
    }
    if (bestEl && bestScore >= 0.45) fuzzy = { element: bestEl, strategy: 'fuzzy', confidence: Math.min(0.85, bestScore) };
  }

  const first = direct.find((c): c is Candidate => Boolean(c?.element));
  if (first) {
    // Guard against a selector that now points at a different element: if the selected
    // element bears no resemblance to the sample but another element matches it closely,
    // the content most likely moved.
    if (fuzzy && t.textSample && first.element !== fuzzy.element) {
      const firstSim = similarity(t.textSample, elementText($, first.element!));
      const fuzzySim = similarity(t.textSample, elementText($, fuzzy.element!));
      if (firstSim < 0.25 && fuzzySim >= 0.8) return fuzzy;
    }
    return first;
  }
  return fuzzy ?? { element: null, strategy: 'none', confidence: 0 };
}

/** Resolve "body>main:1>div:3>p:2" (tag:nth-of-type, 1-based; ":1" may be omitted). */
export function resolveDomPath($: CheerioAPI, path: string): Element | null {
  const parts = path.split('>').map((p) => p.trim()).filter(Boolean);
  let current: Element | null = null;
  for (const part of parts) {
    const [tagRaw, nthRaw] = part.split(':');
    const tag = (tagRaw ?? '').toLowerCase();
    const nth = nthRaw ? Number(nthRaw) : 1;
    if (tag === 'html' && current === null) continue;
    const parent: AnyNode | undefined = current ?? $('html').get(0) ?? $.root().get(0);
    const next: Element | undefined = parent && childrenByTag(parent, tag)[nth - 1];
    if (!next) return null;
    current = next;
  }
  return current;
}

/* ------------------------------------------------------------------------------ traversal */

// Cheerio's .find() and .children() take quadratic time on an element with very many children, so walk directly.

function childrenByTag(node: AnyNode, ...tags: string[]): Element[] {
  return 'children' in node ? node.children.filter((c): c is Element => c.type === 'tag' && tags.includes(c.tagName)) : [];
}

/** The given nodes and their descendants with this tag, in document order. */
function byTag(nodes: AnyNode[], tag: string, found: Element[] = []): Element[] {
  for (const node of nodes) {
    if (node.type === 'tag' && node.tagName === tag) found.push(node);
    if ('children' in node) byTag(node.children, tag, found);
  }
  return found;
}

/* ------------------------------------------------------------------------------ blocks */

function blockKind(tag: string): BlockKind {
  if (HEADING_TAGS.has(tag)) return 'heading';
  if (tag === 'p') return 'paragraph';
  if (tag === 'li' || tag === 'dt' || tag === 'dd') return 'list_item';
  if (tag === 'tr') return 'table_row';
  return 'other';
}

function collectBlocks($: CheerioAPI, root: Cheerio<AnyNode>): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  let buffer = '';
  let bufferKind: BlockKind = 'other';

  const flush = () => {
    const text = normalizeText(buffer).replace(/\n+/g, ' ');
    if (text) blocks.push({ kind: bufferKind, text });
    buffer = '';
    bufferKind = 'other';
  };

  const walk = (node: AnyNode, inheritedKind: BlockKind | null) => {
    if (node.type === 'text') {
      buffer += (node as unknown as { data: string }).data;
      if (inheritedKind) bufferKind = inheritedKind;
      return;
    }
    if (node.type !== 'tag' && node.type !== 'root') return;
    const el = node as Element;
    const tag = el.tagName?.toLowerCase?.() ?? '';
    if (tag === 'br') {
      buffer += ' ';
      return;
    }
    if (tag === 'tr') {
      flush();
      const cells = childrenByTag(el, 'td', 'th')
        .map((c) => normalizeText($(c).text()).replace(/\n+/g, ' '))
        .filter(Boolean);
      if (cells.length) blocks.push({ kind: 'table_row', text: cells.join(' | ') });
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) flush();
    const kind = isBlock ? (blockKind(tag) === 'other' ? inheritedKind : blockKind(tag)) : inheritedKind;
    for (const child of el.children ?? []) walk(child as AnyNode, kind);
    if (isBlock) {
      if (buffer.trim() && kind) bufferKind = kind;
      flush();
    }
  };

  root.each((_, el) => walk(el, null));
  flush();
  return blocks;
}

function collectLinks($: CheerioAPI, root: Cheerio<AnyNode>, baseUrl?: string): LinkValue[] {
  const seen = new Set<string>();
  const links: LinkValue[] = [];
  for (const el of byTag(root.toArray(), 'a')) {
    const raw = el.attribs.href;
    if (raw === undefined) continue;
    if (/^\s*(javascript|data|vbscript):/i.test(raw) || raw.startsWith('#')) continue;
    const href = canonicalizeUrl(raw, baseUrl);
    const text = normalizeText($(el).text()).replace(/\n+/g, ' ');
    const key = `${href}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ href, text });
  }
  return links;
}

function collectTables($: CheerioAPI, root: Cheerio<AnyNode>): string[][][] {
  const tables: string[][][] = [];
  for (const table of byTag(root.toArray(), 'table')) {
    const rows: string[][] = [];
    for (const tr of byTag([table], 'tr')) {
      const cells = childrenByTag(tr, 'td', 'th').map((c) => normalizeText($(c).text()).replace(/\n+/g, ' '));
      if (cells.some(Boolean)) rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }
  return tables;
}

/** Tag-only skeleton of block elements; ignores classes, ids and inline wrappers. */
function structureSignature($: CheerioAPI, root: Cheerio<AnyNode>): string {
  const parts: string[] = [];
  const walk = (node: AnyNode, depth: number) => {
    if (node.type !== 'tag') return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (BLOCK_TAGS.has(tag)) parts.push(`${depth}:${tag}`);
    for (const child of el.children ?? []) walk(child as AnyNode, depth + (BLOCK_TAGS.has(tag) ? 1 : 0));
  };
  root.each((_, el) => walk(el, 0));
  return parts.join(',');
}

function readMetadata($: CheerioAPI): Record<string, string> {
  const meta: Record<string, string> = {};
  const keys = [
    'description', 'og:title', 'og:description', 'og:type', 'og:url',
    'product:price:amount', 'product:price:currency', 'og:price:amount', 'og:price:currency',
    'article:modified_time', 'article:published_time',
  ];
  $('meta').each((_, el) => {
    const name = ($(el).attr('name') ?? $(el).attr('property') ?? '').toLowerCase();
    const content = $(el).attr('content');
    if (content && keys.includes(name)) meta[name] = normalizeText(content).slice(0, 500);
  });
  const canonical = $('link[rel="canonical"]').attr('href');
  if (canonical) meta.canonical = canonical;
  const itemPrice = $('[itemprop="price"]').first();
  if (itemPrice.length) meta['itemprop:price'] = itemPrice.attr('content') ?? normalizeText(itemPrice.text());
  return meta;
}
