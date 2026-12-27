/**
 * Describes a page element with several independent signals so the backend can find it again after
 * the markup drifts. Only text and an allow-list of attributes are read: never form values.
 */
import type { TargetFingerprint } from '@pulse/change-engine';

const STABLE_ATTRS = ['itemprop', 'data-testid', 'data-test', 'data-qa', 'aria-label', 'role', 'name'];

/** Heuristic for generated ids / class names (hashes, CSS-in-JS, framework counters). */
export function looksGenerated(token: string): boolean {
  return (
    token.length > 40 ||
    /\d{4,}/.test(token) ||
    /^(?:css|sc|jsx|jss|emotion|svelte|_|:r|ember|react)[-_:]?[a-z0-9]*\d/i.test(token) ||
    /[0-9a-f]{8,}/i.test(token) ||
    /(?:^|[-_])(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{5,}$/i.test(token)
  );
}

export const visibleText = (el: Element): string => {
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('script,style,noscript,template,input,textarea,select').forEach((n) => n.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
};

/** Inputs and editable regions can hold private data, so they cannot be monitored. */
export const isSensitive = (el: Element): boolean => el.closest('input,textarea,select,[contenteditable=""],[contenteditable="true"]') !== null;

const unique = (sel: string, el: Element) => {
  const found = el.ownerDocument.querySelectorAll(sel);
  return found.length === 1 && found[0] === el;
};

const nth = (el: Element) => {
  let n = 1;
  for (let s = el.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === el.tagName) n++;
  return n;
};

export function buildSelector(el: Element): string {
  const esc = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`).replace(/^(-?)(\d)/, '$1\\3$2 ');
  const step = (e: Element): string => {
    const tag = e.tagName.toLowerCase();
    if (e.id && !looksGenerated(e.id)) return `#${esc(e.id)}`;
    for (const a of STABLE_ATTRS.slice(0, 4)) {
      const v = e.getAttribute(a);
      if (v && v.length < 80 && !looksGenerated(v)) return `${tag}[${a}="${v.replace(/["\\]/g, '\\$&')}"]`;
    }
    return tag + [...e.classList].filter((c) => !looksGenerated(c)).slice(0, 2).map((c) => `.${esc(c)}`).join('');
  };
  let path = '';
  for (let cur: Element | null = el; cur && cur !== cur.ownerDocument.documentElement; cur = cur.parentElement) {
    const base = step(cur);
    const tail = path ? ` > ${path}` : '';
    if (unique(base + tail, el)) return base + tail;
    const pos = base.startsWith('#') ? base : `${base}:nth-of-type(${nth(cur)})`;
    if (unique(pos + tail, el)) return pos + tail;
    path = pos + tail;
  }
  return path;
}

export function fingerprint(el: Element): TargetFingerprint {
  const parts: string[] = [];
  for (let cur: Element | null = el; cur && cur !== el.ownerDocument.documentElement; cur = cur.parentElement) parts.unshift(`${cur.tagName.toLowerCase()}:${nth(cur)}`);

  const attributes: Record<string, string> = {};
  for (const a of STABLE_ATTRS) {
    const v = el.getAttribute(a);
    if (v && v.length <= 200) attributes[a] = v;
  }
  let heading: Element | null = null;
  for (const h of el.ownerDocument.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    if (h === el || h.contains(el) || !(h.compareDocumentPosition(el) & 4 /* el follows h */)) continue;
    heading = h;
  }
  const selector = buildSelector(el);
  return {
    selector: selector.length <= 1000 ? selector : undefined,
    domPath: parts.join('>').length <= 1000 ? parts.join('>') : undefined,
    tag: el.tagName.toLowerCase(),
    ...(el.id && !looksGenerated(el.id) ? { id: el.id.slice(0, 200) } : {}),
    stableClasses: [...el.classList].filter((c) => !looksGenerated(c)).slice(0, 10),
    ...(Object.keys(attributes).length ? { attributes } : {}),
    textSample: visibleText(el).slice(0, 500),
    ...(heading ? { headingContext: visibleText(heading).slice(0, 300) } : {}),
  };
}

/** Suggest a monitor type from the selected text. The user can change it. */
export function guessType(text: string): 'price' | 'deadline' | 'general' {
  if (/(?:[$€£¥₹]|\b(?:USD|EUR|GBP|LKR|INR)|\bRs\.?)\s?\d/i.test(text) || /\d\s?(?:€|USD|EUR|GBP|LKR)/.test(text)) return 'price';
  if (/\b(?:deadline|due|closes?|closing|apply by|expires?|until)\b/i.test(text)) return 'deadline';
  return 'general';
}
