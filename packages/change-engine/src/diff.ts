/** Sequence diffing (LCS-based) for blocks and words. */
import type { DiffSegment } from './types.js';

export type Op<T> = { op: 'equal' | 'insert' | 'delete'; item: T };

/** Classic LCS diff. Sizes are bounded by the caller; falls back to delete-all/insert-all beyond `maxCells`. */
export function diffSequences<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean = Object.is, maxCells = 4_000_000): Op<T>[] {
  // Trim common prefix / suffix first – most real-world changes are local.
  let start = 0;
  while (start < a.length && start < b.length && eq(a[start]!, b[start]!)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && eq(a[endA - 1]!, b[endB - 1]!)) {
    endA--;
    endB--;
  }
  const prefix: Op<T>[] = a.slice(0, start).map((item) => ({ op: 'equal', item }));
  const suffix: Op<T>[] = a.slice(endA).map((item) => ({ op: 'equal', item }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  let middle: Op<T>[];
  if (n === 0) middle = midB.map((item) => ({ op: 'insert', item }));
  else if (m === 0) middle = midA.map((item) => ({ op: 'delete', item }));
  else if ((n + 1) * (m + 1) > maxCells) {
    middle = [...midA.map((item) => ({ op: 'delete' as const, item })), ...midB.map((item) => ({ op: 'insert' as const, item }))];
  } else {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = eq(midA[i]!, midB[j]!) ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
      }
    }
    middle = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (eq(midA[i]!, midB[j]!)) {
        middle.push({ op: 'equal', item: midA[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) {
        middle.push({ op: 'delete', item: midA[i]! });
        i++;
      } else {
        middle.push({ op: 'insert', item: midB[j]! });
        j++;
      }
    }
    while (i < n) middle.push({ op: 'delete', item: midA[i++]! });
    while (j < m) middle.push({ op: 'insert', item: midB[j++]! });
  }
  return [...prefix, ...middle, ...suffix];
}

/** Word-level diff for display. Whitespace is kept attached so segments concatenate back to the text. */
export function diffWords(before: string, after: string): DiffSegment[] {
  const tok = (s: string) => s.match(/\s+|[^\s]+/g) ?? [];
  const ops = diffSequences(tok(before), tok(after), (x, y) => x === y, 2_500_000);
  const out: DiffSegment[] = [];
  for (const { op, item } of ops) {
    const last = out[out.length - 1];
    if (last && last.op === op) last.text += item;
    else out.push({ op, text: item });
  }
  // Attach pure-whitespace equal segments between two changes to make output readable.
  return out.filter((s) => s.text.length > 0);
}
