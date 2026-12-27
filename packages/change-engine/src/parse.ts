/**
 * Every HTML string enters the engine here. Pages are untrusted, and DOM algorithms (ours and the libraries')
 * take quadratic time or overflow the stack on absurdly deep trees, so parsing stops at a depth limit.
 */
import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { adapter } from 'parse5-htmlparser2-tree-adapter';
import { PulseEngineError } from './errors.js';

/** Chrome also limits DOM nesting to 512. */
export const MAX_DEPTH = 512;

const depths = new WeakMap<AnyNode, number>();

function place(parent: AnyNode, child: AnyNode): void {
  // parse5 fills a template's content fragment before attaching the template, so read the template's own depth.
  const depth = (depths.get(parent.type === 'root' && parent.parent ? parent.parent : parent) ?? 0) + 1;
  if (depth > MAX_DEPTH) {
    throw new PulseEngineError(`The page nests elements more than ${MAX_DEPTH} levels deep.`, 'UNSUPPORTED_DOCUMENT');
  }
  depths.set(child, depth);
}

const treeAdapter: typeof adapter = {
  ...adapter,
  appendChild(parent, child) {
    place(parent, child);
    adapter.appendChild(parent, child);
  },
  insertBefore(parent, child, reference) {
    place(parent, child);
    adapter.insertBefore(parent, child, reference);
  },
};

export function parseHtml(html: string): CheerioAPI {
  // With the "u" flag this matches unpaired surrogates only. They crash parse5 before 8.1.1 (CVE-2026-133245).
  return cheerio.load((html ?? '').replace(/[\uD800-\uDFFF]/gu, '\uFFFD'), { treeAdapter });
}
