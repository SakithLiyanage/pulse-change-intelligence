import { describe, expect, it } from 'vitest';
import {
  PulseEngine,
  PulseEngineError,
  explainChange,
  extractDates,
  extractPrices,
  extractStates,
  locateTarget,
  parseLocalizedNumber,
  type TargetFingerprint,
} from '../src/index.js';

const NOW = new Date('2026-12-26T09:00:00Z');
const engine = new PulseEngine();

const page = (body: string, head = '') => `<!doctype html><html><head><title>Fixture</title>${head}</head><body>${body}</body></html>`;

const admissions = (deadline: string, extra = '') =>
  page(`
  <nav class="nav-x1"><a href="/">Home</a><a href="/apply?utm_source=nav">Apply</a></nav>
  <main>
    <h1>Graduate Admissions 2027</h1>
    <section id="dates"><h2>Key dates</h2><p class="deadline">${deadline}</p></section>
    ${extra}
  </main>
  <footer>© 2026 University · Rendered 12:01:33</footer>`);

const product = (price: string, stock: string, ad = 'Buy ShinyWidget today!', cls = 'price') =>
  page(`
  <div class="ad-banner"><p>${ad}</p></div>
  <main>
    <h1>Noise Cancelling Headphones X200</h1>
    <div class="product"><span class="${cls}" itemprop="price">${price}</span><p class="stock">${stock}</p></div>
    <p>Updated 5 minutes ago · 1,204 people are viewing this</p>
  </main>`);

describe('value extraction', () => {
  it('parses localized numbers', () => {
    expect(parseLocalizedNumber('1,299.99')).toBe(1299.99);
    expect(parseLocalizedNumber('1.299,99')).toBe(1299.99);
    expect(parseLocalizedNumber('12,5')).toBe(12.5);
    expect(parseLocalizedNumber('4500')).toBe(4500);
  });

  it('extracts prices with currencies', () => {
    const prices = extractPrices('Now $1,299.99 (was US$1,499) · Rs. 4,500 · 39,90 €');
    expect(prices.map((p) => [p.amount, p.currency])).toEqual([
      [1299.99, 'USD'],
      [1499, 'USD'],
      [4500, 'LKR'],
      [39.9, 'EUR'],
    ]);
  });

  it('extracts dates in several formats and infers the year', () => {
    const dates = extractDates('Opens 2027-01-05. Closes on January 20. Interviews 3rd of February 2027.', NOW);
    expect(dates.map((d) => d.iso)).toEqual(['2027-01-05', '2027-01-20', '2027-02-03']);
    expect(dates[1]!.hasYear).toBe(false);
  });

  it('extracts availability and status states without substring confusion', () => {
    expect(extractStates('Currently unavailable. Applications closed.')).toEqual(['applications closed', 'currently unavailable']);
    expect(extractStates('Back in stock!')).toEqual(['back in stock']);
  });
});

describe('critical scenarios', () => {
  it('1. detects an exact text modification', async () => {
    const r = await engine.compare({
      previous: { html: page('<main><p>The office is located on Level 3, Building A.</p></main>') },
      current: { html: page('<main><p>The office is located on Level 5, Building C.</p></main>') },
      context: { now: NOW },
    });
    expect(r.changed).toBe(true);
    expect(r.changes[0]!.category).toBe('modification');
    expect(r.changes[0]!.before).toContain('Level 3');
    expect(r.changes[0]!.after).toContain('Level 5');
    expect(r.textDiff.some((s) => s.op === 'insert' && s.text.includes('5'))).toBe(true);
  });

  it('2. detects a semantic deadline change with reworded text', async () => {
    const r = await engine.compare({
      previous: { html: admissions('Applications close on January 20.'), capturedAt: NOW },
      current: { html: admissions('Final application deadline: January 15.'), capturedAt: NOW },
      context: { type: 'deadline', importance: 'high', now: NOW },
    });
    const deadline = r.changes.find((c) => c.category === 'deadline_change');
    expect(deadline).toBeDefined();
    expect(deadline!.details).toMatchObject({ from: '2027-01-20', to: '2027-01-15', deltaDays: -5, direction: 'earlier' });
    expect(deadline!.before).toBe('Applications close on January 20.');
    expect(deadline!.after).toBe('Final application deadline: January 15.');
    // folded into the date change, not reported twice
    expect(r.changes.filter((c) => c.category === 'modification')).toHaveLength(0);
    expect(['high', 'critical']).toContain(r.importance.level);
    const explanation = engine.explain(deadline!, 'Grad admissions');
    expect(explanation.summary).toContain('moved earlier by 5 days');
    expect(explanation.facts.join(' ')).toContain('January 20, 2027');
    expect(explanation.inferences.length).toBeGreaterThan(0);
  });

  it('3. ignores a random CSS class / id change', async () => {
    const before = product('$249.00', 'In stock', 'Buy ShinyWidget today!', 'price css-1x2y3z');
    const after = product('$249.00', 'In stock', 'Buy ShinyWidget today!', 'price css-9q8w7e').replace('<main>', '<main id="r-88231">');
    const r = await engine.compare({ previous: { html: before }, current: { html: after }, context: { now: NOW } });
    expect(r.changed).toBe(false);
  });

  it('4. ignores unrelated advertisement changes and volatile counters', async () => {
    const before = product('$249.00', 'In stock', 'Buy ShinyWidget today!');
    const after = product('$249.00', 'In stock', 'Mega sale on GadgetPro – 70% off!').replace('5 minutes ago', '2 hours ago').replace('1,204', '987');
    const r = await engine.compare({ previous: { html: before }, current: { html: after }, context: { now: NOW } });
    expect(r.changed).toBe(false);
    expect(r.ignored.join(' ')).toMatch(/volatile/i);
  });

  it('5. detects a price reduction with magnitude', async () => {
    const r = await engine.compare({
      previous: { html: product('$249.00', 'In stock') },
      current: { html: product('$199.00', 'In stock') },
      context: { type: 'price', now: NOW },
    });
    const price = r.changes.find((c) => c.category === 'price_change')!;
    expect(price.details).toMatchObject({ from: 249, to: 199, delta: -50, direction: 'decrease', currency: 'USD' });
    expect(price.details.percent).toBeCloseTo(-20.08, 1);
    expect(price.importance.level === 'high' || price.importance.level === 'critical').toBe(true);
    expect(engine.explain(price).summary).toMatch(/Price dropped from USD 249 to USD 199/);
  });

  it('6. detects removed content', async () => {
    const list = (items: string[]) => page(`<main><h2>Open positions</h2><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul></main>`);
    const r = await engine.compare({
      previous: { html: list(['Senior Backend Engineer – Colombo', 'Product Designer – Remote', 'Data Analyst – Kandy']) },
      current: { html: list(['Senior Backend Engineer – Colombo', 'Data Analyst – Kandy']) },
      context: { type: 'job', now: NOW },
    });
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({ category: 'removal', before: 'Product Designer - Remote' });
    expect(r.changes[0]!.details.listing).toBe('removed');
    expect(explainChange(r.changes[0]!).summary).toMatch(/^Listing removed: “/);
  });

  it('10. handles invalid or empty webpage content without throwing', async () => {
    const r = await engine.compare({ previous: { html: '' }, current: { html: '<<<div><p>broken <b>html' }, context: { now: NOW } });
    expect(r.changed).toBe(true);
    const same = await engine.compare({ previous: { html: '\u0000\u0001' }, current: { html: '' } });
    expect(same.changed).toBe(false);
    await expect(engine.compare({ previous: undefined as never, current: { html: '' } })).rejects.toBeInstanceOf(PulseEngineError);
  });
});

describe('classification', () => {
  it('detects availability changes', async () => {
    const r = await engine.compare({
      previous: { html: product('$249.00', 'Out of stock') },
      current: { html: product('$249.00', 'Back in stock') },
      context: { type: 'price', now: NOW },
    });
    expect(r.changes[0]!.category).toBe('availability_change');
    expect(r.changes[0]!.details).toMatchObject({ from: ['out of stock'], to: ['back in stock'] });
  });

  it('flags breaking changes and deprecations in documentation', async () => {
    const doc = (body: string) => page(`<main><h2>fetchUser()</h2><p>${body}</p></main>`);
    const r = await engine.compare({
      previous: { html: doc('Returns the user object. Available since v2.1.') },
      current: { html: doc('Deprecated in v3.0: Returns the user object. Breaking change: now returns a Promise.') },
      context: { type: 'documentation', now: NOW },
    });
    const d = r.changes.find((c) => c.category === 'document_update')!;
    expect(d.details).toMatchObject({ breaking: true, deprecation: true, version: { from: 'v2.1', to: 'v3.0' } });
  });

  it('ignores cosmetic-only edits at medium sensitivity, reports them at high', async () => {
    const a = { html: page('<main><p>Submit your thesis by the end of term.</p></main>') };
    const b = { html: page('<main><p>Submit your thesis  by the END of term</p></main>') };
    expect((await engine.compare({ previous: a, current: b })).changed).toBe(false);
    expect((await engine.compare({ previous: a, current: b, context: { sensitivity: 'high' } })).changed).toBe(true);
  });

  it('reports a markup-only change only at high sensitivity', async () => {
    const a = { html: page('<main><p>Office hours: 9–5</p></main>') };
    const b = { html: page('<main><div><p>Office hours: 9–5</p></div></main>') };
    expect((await engine.compare({ previous: a, current: b })).changed).toBe(false);
    const high = await engine.compare({ previous: a, current: b, context: { sensitivity: 'high' } });
    expect(high.changes[0]!.category).toBe('structural_change');
  });

  it('rejects absurdly deep documents quickly and tolerates broken surrogates', () => {
    const deep = [
      '<div>'.repeat(200_000),
      '<div></x>'.repeat(100_000),
      '<span><div></span>'.repeat(50_000),
      '<template>'.repeat(50_000),
    ];
    for (const html of deep) {
      const started = Date.now();
      expect(() => engine.extract(html)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_DOCUMENT' }));
      expect(Date.now() - started).toBeLessThan(2000);
    }
    const started = Date.now();
    expect(engine.extract('<p>x</p>'.repeat(50_000)).blocks).toHaveLength(50_000);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(engine.extract(`${'<div>'.repeat(300)}<p>Hello</p>`).text).toBe('Hello');
    expect(engine.extract('<p>a\uDC00\uDC00b \u{1F600}</p>').text).toContain('\u{1F600}');
  });

  it('summarizes a rewritten page instead of flooding the user', async () => {
    const rows = (f: (i: number) => string) => ({ html: `<main>${Array.from({ length: 10_000 }, (_, i) => `<p>${f(i)}</p>`).join('')}</main>` });
    const started = Date.now();
    const r = await engine.compare({ previous: rows((i) => `Alpha ${i} beta gamma`), current: rows((i) => `Delta w${i * 7} epsilon zeta`) });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.changes).toHaveLength(50);
    const more = r.changes.find((c) => c.details.kind === 'more_changes')!;
    expect(more.details.count).toBe(19_951);
    expect(engine.explain(more).summary).toMatch(/19951 more changes/);
  }, 20_000);

  it('reserves "critical" for urgent dates or things the user marked important', async () => {
    const level = async (date: string, importance: 'normal' | 'high') =>
      (await engine.compare({
        previous: { html: admissions('Applications close on January 30.'), capturedAt: NOW },
        current: { html: admissions(`Applications close on ${date}.`), capturedAt: NOW },
        context: { type: 'deadline', importance, now: NOW },
      })).importance.level;
    expect(await level('January 25', 'normal')).toBe('high');
    expect(await level('December 28', 'normal')).toBe('critical');
    expect(await level('January 25', 'high')).toBe('critical');
  });

  it('keeps confidence separate from importance', async () => {
    const r = await engine.compare({
      previous: { html: product('$249.00', 'In stock') },
      current: { html: product('$248.50', 'In stock') },
      context: { type: 'price', importance: 'low' },
    });
    const c = r.changes[0]!;
    expect(c.confidence).toBeGreaterThan(0.9);
    expect(c.importance.score).toBeLessThan(40);
  });
});

describe('element location', () => {
  const target: TargetFingerprint = {
    selector: 'section#dates > p.deadline',
    domPath: 'body>main>section>p',
    tag: 'p',
    id: undefined,
    stableClasses: ['deadline'],
    textSample: 'Applications close on January 20.',
    headingContext: 'Key dates',
  };

  it('extracts only the selected element', () => {
    const c = engine.extract(admissions('Applications close on January 20.', '<p>Unrelated: tuition is $4,000.</p>'), { target, referenceDate: NOW });
    expect(c.text).toBe('Applications close on January 20.');
    expect(c.prices).toHaveLength(0);
    expect(c.locate.strategy).toBe('selector');
  });

  it('falls back when the selector breaks', () => {
    const changed = page(`<main><h1>Graduate Admissions 2027</h1><div class="wrap-7"><h2>Key dates</h2><div class="when">Applications close on January 20.</div></div></main>`);
    const located = locateTarget(changed, { ...target, tag: 'div', domPath: 'body>main>section:2>p' });
    expect(located.found).toBe(true);
    expect(located.strategy).toBe('fuzzy');
    expect(located.html).toContain('Applications close on January 20.');
  });

  it('prefers a strong text match over a selector that now points elsewhere', () => {
    const moved = page(`<main><section id="dates"><h2>Key dates</h2><p class="deadline">Campus tours every Friday.</p><p>Applications close on January 20.</p></section></main>`);
    const located = locateTarget(moved, target);
    expect(located.html).toContain('Applications close on January 20.');
  });
});

describe('plugins and semantic hybrid', () => {
  it('reports only the new item when timestamps and counters change with it', async () => {
    const list = (items: string[], noise: string) => page(`<main><h1>Open roles</h1><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul><p>${noise}</p></main>`);
    const r = await engine.compare({
      previous: { html: list(['Product Designer, Remote'], 'Updated 45 minutes ago') },
      current: { html: list(['Product Designer, Remote', 'Data Analyst, London'], 'Updated 34 minutes ago') },
      context: { type: 'job', now: NOW },
    });
    expect(r.changes.map((c) => [c.category, c.after])).toEqual([['addition', 'Data Analyst, London']]);
  });

  it.each([
    ['a new deadline', 'deadline', '<p>Apply by January 20, 2027.</p>', '<p>Apply by January 20, 2027.</p><p>Scholarship deadline: February 10, 2027.</p>', ['New deadline found: February 10, 2027.']],
    ['a removed deadline', 'deadline', '<p>Apply by January 20, 2027.</p><p>Scholarship deadline: February 10, 2027.</p>', '<p>Apply by January 20, 2027.</p>', ['Deadline February 10, 2027 was removed.']],
    ['a closure notice', 'general', '<p>Bring your card.</p>', '<p>Bring your card.</p><p>The room will be closed on Friday.</p>', ['Status is now "closed": “The room will be closed on Friday”.']],
    ['a stock change', 'price', '<p>Shoes</p><p>In stock</p>', '<p>Shoes</p><p>Sold out</p>', ['Availability changed from "in stock" to "sold out".']],
    ['a price and stock change', 'price', '<p>Shoes</p><p>$20.00</p><p>In stock</p>', '<p>Shoes</p><p>$15.00</p><p>Sold out</p>', ['Price dropped from USD 20 to USD 15 (-25%).', 'Availability changed from "in stock" to "sold out".']],
    ['a listing with a date', 'job', '<ul><li>Designer</li></ul>', '<ul><li>Designer</li><li>Data Analyst, apply by February 10, 2027</li></ul>', ['New listing: “Data Analyst, apply by February 10, 2027”.']],
    ['two listings', 'job', '<ul><li>Designer</li></ul>', '<ul><li>Designer</li><li>Data Analyst</li><li>Engineer</li></ul>', ['New listing: “Data Analyst”.', 'New listing: “Engineer”.']],
    ['a documentation section', 'documentation', '<h2>Keys</h2><p>Send a key.</p>', '<h2>Keys</h2><p>Send a key.</p><h2>Rate limits</h2><p>100 requests a minute.</p>', ['Documentation gained “Rate limits”.']],
    ['a new product', 'price', '<ul><li>Trail Runner $129.00</li></ul>', '<ul><li>Trail Runner $129.00</li><li>City Walker $79.00</li></ul>', ['Added: “City Walker $79.00”.']],
  ] as const)('reports %s once', async (_, type, before, after, summaries) => {
    const r = await engine.compare({ previous: { html: page(`<main>${before}</main>`) }, current: { html: page(`<main>${after}</main>`) }, context: { type, now: NOW } });
    expect(r.changes.map((c) => explainChange(c).summary)).toEqual(summaries);
  });

  it('keeps plugin noise out of the result when something else changed', async () => {
    const e = new PulseEngine({ plugins: [{ name: 'promo', noiseFilters: [(t) => t.replace(/PROMO-[A-Z0-9]+/g, 'PROMO')] }] });
    const r = await e.compare({
      previous: { html: page('<main><h1>Shop</h1><p>Use PROMO-A1B2 today</p></main>') },
      current: { html: page('<main><h1>Shop</h1><p>Use PROMO-Z9Y8 today</p><p>We now ship to Norway.</p></main>') },
    });
    expect(r.changes.map((c) => c.after)).toEqual(['We now ship to Norway.']);
  });

  it('runs plugin noise filters and comparators', async () => {
    const e = new PulseEngine({
      plugins: [
        {
          name: 'promo-mask',
          noiseFilters: [(t) => t.replace(/PROMO-[A-Z0-9]+/g, 'PROMO')],
          comparators: [
            ({ current }) =>
              current.text.includes('recall') ? [{ category: 'other', before: null, after: 'recall', details: {}, confidence: 1, source: 'recall-plugin' }] : [],
          ],
        },
      ],
    });
    const r1 = await e.compare({ previous: { html: page('<p>Code PROMO-AB12</p>') }, current: { html: page('<p>Code PROMO-ZZ99</p>') } });
    expect(r1.changed).toBe(false);
    expect(() => e.use({ name: 'promo-mask' })).toThrow(PulseEngineError);
  });

  it('consults the semantic comparator only for unexplained rewording, and falls back on failure', async () => {
    let calls = 0;
    const hybrid = new PulseEngine({
      strategy: 'hybrid',
      semantic: {
        async compare() {
          calls++;
          return { meaningChanged: false, confidence: 0.9 };
        },
      },
    });
    const a = { html: page('<p>Our team replies to every message within two business days.</p>') };
    const b = { html: page('<p>We answer each message in no more than two working days.</p>') };
    const r = await hybrid.compare({ previous: a, current: b });
    expect(calls).toBe(1);
    expect(r.semanticUsed).toBe(true);
    expect(r.changed).toBe(false);

    // Price change is explained deterministically – no semantic call.
    await hybrid.compare({ previous: { html: product('$10', 'In stock') }, current: { html: product('$12', 'In stock') } });
    expect(calls).toBe(1);

    const failing = new PulseEngine({ strategy: 'hybrid', semantic: { compare: () => Promise.reject(new Error('timeout')) } });
    const r2 = await failing.compare({ previous: a, current: b });
    expect(r2.changed).toBe(true);
    expect(r2.ignored.join(' ')).toMatch(/deterministic/);
  });
});

describe('numbers', () => {
  const engine = new PulseEngine();
  const run = (a: string, b: string) => engine.compare({ previous: { html: `<main>${a}</main>` }, current: { html: `<main>${b}</main>` }, context: { type: 'documentation' } });

  it('does not match numbers from unrelated sentences', async () => {
    const r = await run('<p>Current version: 4.1</p><p>The search endpoint returns up to 100 results.</p>', '<p>Current version: 5.0</p><p>Uploads are deprecated and will stop working in version 6.</p>');
    const numbers = r.changes.filter((c) => c.details.kind === 'number');
    expect(numbers.map((c) => [c.before, c.after])).toEqual([['4.1', '5.0']]);
    expect(explainChange(numbers[0]!).summary).toBe('4.1 became 5.0 in “Current version: 5.0”.');
  });
});
