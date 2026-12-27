/** Contract test: what the extension captures must be what the backend's engine finds again. */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { PulseEngine } from '@pulse/change-engine';
import { fingerprintSchema } from '@pulse/shared';
import { buildSelector, fingerprint, guessType, isSensitive, looksGenerated, visibleText } from '../src/fingerprint';

const html = (price: string, wrap = 'css-1x2y3z') => `<!doctype html><html><body>
  <nav><ul><li>Home</li><li>Shop</li></ul></nav>
  <main><h1>Headphones X200</h1>
    <div class="${wrap}"><div class="card"><span class="price">$99.00</span></div><div class="card"><span class="price">${price}</span><p>In stock</p></div></div>
    <h2>Dates</h2><table><tr><td>Opens</td><td>January 5</td></tr><tr><td>Closes</td><td>January 20</td></tr></table>
    <form><input name="card" value="4111"><textarea>secret</textarea></form>
  </main></body></html>`;
const doc = (h: string) => new JSDOM(h).window.document;
const engine = new PulseEngine();

describe('fingerprint', () => {
  it.each([['.card:nth-of-type(2) .price', '$249.00'], ['tr:nth-of-type(2) td:nth-of-type(2)', 'January 20'], ['li:nth-of-type(2)', 'Shop'], ['h1', 'Headphones X200']])('round-trips %s through the engine', (sel, text) => {
    const d = doc(html('$249.00'));
    const el = d.querySelector(sel)!;
    const fp = fingerprint(el);
    expect(fingerprintSchema.parse(fp)).toEqual(fp);
    expect(d.querySelector(buildSelector(el))).toBe(el);
    expect(engine.extract(html('$249.00'), { target: fp }).text).toBe(text);
  });

  it('still finds the element after its value and generated classes change', () => {
    const fp = fingerprint(doc(html('$249.00')).querySelectorAll('.price')[1]!);
    expect(engine.extract(html('$199.00', 'css-9q8w7e'), { target: fp }).text).toBe('$199.00');
  });

  it('never captures form values and refuses form fields', () => {
    const d = doc(html('$1'));
    expect(JSON.stringify(fingerprint(d.querySelector('main')!))).not.toMatch(/4111|secret/);
    expect(visibleText(d.querySelector('form')!)).toBe('');
    expect(isSensitive(d.querySelector('input')!)).toBe(true);
    expect(isSensitive(d.querySelector('h1')!)).toBe(false);
  });

  it('recognises generated names', () => {
    for (const t of ['css-1x2y3z', 'sc-a1b2c3', 'r-88231', 'a3f9c2d17b']) expect(looksGenerated(t), t).toBe(true);
    for (const t of ['price', 'product-title', 'deadline', 'col-2', 'main_content']) expect(looksGenerated(t), t).toBe(false);
  });

  it('suggests a type', () => {
    expect(guessType('Rs. 4,500')).toBe('price');
    expect(guessType('Applications close on January 20')).toBe('deadline');
    expect(guessType('Hello')).toBe('general');
  });
});
