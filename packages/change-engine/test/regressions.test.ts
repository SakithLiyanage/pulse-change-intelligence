/** Each case here used to raise a false alert, or hide or misstate a real one. */
import { describe, expect, it } from 'vitest';
import { PulseEngine, type CompareContext } from '../src/index.js';

const engine = new PulseEngine();
const at = (day: string) => new Date(`${day}T12:00:00Z`);
async function compare(before: string, after: string, context: CompareContext = {}, days: [string, string] = ['2027-01-02', '2027-01-03']) {
  const extract = (body: string, day: string) => engine.extract(`<body><main>${body}</main></body>`, { referenceDate: at(day) });
  const result = await engine.compare({ previous: extract(before, days[0]), current: extract(after, days[1]), context: { now: at(days[1]), ...context } });
  return { ...result, said: result.changes.map((c) => engine.explain(c).summary) };
}
const prices = (html: string) => engine.extract(`<body><main>${html}</main></body>`).prices.map((p) => [p.amount, p.currency]);
const list = (items: Array<[string, number]>) => `<h2>Shop</h2><ul>${items.map(([n, p]) => `<li>${n} <b>$${p}</b></li>`).join('')}</ul>`;
const SHOP: Array<[string, number]> = [['Walnut desk', 110], ['Oak bookshelf', 220], ['Leather armchair', 330], ['Brass floor lamp', 440], ['Wool carpet', 550]];

describe('prices', () => {
  it('does not join a price with the number after it', () => {
    expect(prices('<p>$49</p><p>250 reviews</p>')).toEqual([[49, 'USD']]);
    expect(prices('<p><span>$49</span> <span>250 reviews</span></p>')).toEqual([[49, 'USD']]);
    expect(prices('<p>1 299 €</p>')).toEqual([[1299, 'EUR']]);
    expect(prices('<p>Rs 12 500</p>')).toEqual([[12500, 'LKR']]);
  });

  it('reads dots between thousands in euro prices', async () => {
    expect(prices('<p>1.299 €</p><p>€ 12.500</p><p>1.299,50 €</p><p>$1.299</p><p>€1.50</p>')).toEqual([[1299, 'EUR'], [12500, 'EUR'], [1299.5, 'EUR'], [1.299, 'USD'], [1.5, 'EUR']]);
    const { changes } = await compare('<p>999 €</p>', '<p>1.099 €</p>', { type: 'price' });
    expect(changes).toMatchObject([{ category: 'price_change', details: { direction: 'increase', delta: 100 } }]);
  });

  it('follows products, not positions, when a list shifts', async () => {
    const shifted = await compare(list(SHOP), list([...SHOP.slice(1), ['Marble side table', 660]]), { type: 'price' });
    expect(shifted.changes.map((c) => c.category).sort()).toEqual(['addition', 'removal']);

    const withDiscount = SHOP.slice(1).map(([n, p]): [string, number] => [n, n === 'Leather armchair' ? 300 : p]);
    const { changes } = await compare(list(SHOP), list([...withDiscount, ['Marble side table', 660]]), { type: 'price' });
    expect(changes.filter((c) => c.category === 'price_change')).toMatchObject([{ details: { from: 330, to: 300 } }]);
  });

  it('still reports every real price change', async () => {
    const all = await compare(list(SHOP), list(SHOP.map(([n, p]) => [n, p - 10])), { type: 'price' });
    expect(all.changes.filter((c) => c.category === 'price_change').map((c) => c.details.delta)).toEqual([-10, -10, -10, -10, -10]);
    const sale = await compare('<p>Was $100 Now $80</p>', '<p>Was $80 Now $60</p>', { type: 'price' });
    expect(sale.changes.map((c) => [c.details.from, c.details.to])).toEqual(expect.arrayContaining([[100, 80], [80, 60]]));
    const bare = await compare('<p>$100</p><p>$80</p><p>In stock</p>', '<p>$100</p><p>$70</p><p>Sold out</p>', { type: 'price' });
    expect(bare.changes.map((c) => c.category).sort()).toEqual(['availability_change', 'price_change']);
    const reworded = await compare('<p>Shipping $5</p><p>Price: $100</p>', '<p>Shipping $5</p><p>Now only $80!</p>', { type: 'price' });
    expect(reworded.changes).toMatchObject([{ category: 'price_change', details: { from: 100, to: 80 } }]);
  });

  it('reports a currency change without comparing the amounts', async () => {
    const { said, changes } = await compare('<p>Price: $100</p>', '<p>Price: €100</p>', { type: 'price' });
    expect(said).toEqual(['Price changed from USD 100 to EUR 100.']);
    expect(changes[0]!.details.percent).toBeNull();
  });
});

describe('dates', () => {
  it('does not move a date without a year when that date passes', async () => {
    const dates = '<p>Applications close on March 1.</p>';
    const { changes } = await compare(`${dates}<p>Hello world</p>`, `${dates}<p>Another sentence entirely</p>`, { type: 'deadline' }, ['2027-02-20', '2027-05-05']);
    expect(changes.map((c) => c.category)).toEqual(['modification']);
    const real = await compare(dates, '<p>Applications close on March 8.</p>', { type: 'deadline' }, ['2027-02-20', '2027-02-21']);
    expect(real.changes).toMatchObject([{ category: 'deadline_change', details: { deltaDays: 7 } }]);
  });

  it('does not build a date from two separate blocks', () => {
    expect(engine.extract('<body><p>Open in March</p><p>12 positions</p></body>').dates).toEqual([]);
  });
});

describe('order', () => {
  const [a, b, c] = ['<p>Alpha section about cats.</p>', '<p>Beta section about dogs.</p>', '<p>Gamma section on birds.</p>'];
  it('does not report moved text as removed and added', async () => {
    const moved = await compare(a + b + c, b + c + a);
    expect(moved.changes).toEqual([]);
    expect(moved.ignored.join()).toContain('different order');
    expect((await compare(a + b + c, b + c + a, { sensitivity: 'high' })).changes).toHaveLength(1);
  });
  it('still reports an edit next to moved text, and a repeated block that disappears', async () => {
    const edited = await compare(a + b + c, `${b}<p>Gamma section on reptiles.</p>${a}`);
    expect(edited.changes).toMatchObject([{ category: 'modification', after: 'Gamma section on reptiles.' }]);
    expect((await compare(a + b + a + c, b + a + c)).changes.map((x) => x.category)).toEqual(['removal']);
  });
});

it('never cuts an emoji in half', () => {
  const x = engine.extract(`<body><p>a${'🔥'.repeat(30)} $49 on January 20, 2028 ${'🔥'.repeat(41)}b</p></body>`);
  for (const v of [...x.prices, ...x.dates]) expect(/[\uD800-\uDFFF]/u.test(v.context)).toBe(false);
});
