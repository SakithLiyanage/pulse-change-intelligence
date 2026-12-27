# @pulse/change-engine

Finds meaningful changes between two versions of a web page. Deterministic, with an optional semantic comparator.

```ts
import { PulseEngine } from '@pulse/change-engine';

const pulse = new PulseEngine();
const result = await pulse.compare({
  previous: { html: '<p>Applications close on January 20.</p>' },
  current: { html: '<p>Final deadline: January 15.</p>' },
  context: { type: 'deadline', importance: 'high' },
});
result.changes[0].category; // "deadline_change"
result.changes[0].details;  // { from: "…-01-20", to: "…-01-15", deltaDays: -5, direction: "earlier", … }
pulse.explain(result.changes[0]).summary;
```

- `extract(html, { target, baseUrl, referenceDate })` returns text, prices, dates, numbers, states, links and tables. `target`
  is a `TargetFingerprint` with several signals for finding one element.
- `compare({ previous, current, context })` accepts `{ html }` or extracted content. `context.sensitivity` is `low`, `medium`
  (default) or `high`.
- `confidence` is how likely the category is right. `importance` is how much it matters. They are independent.
- `new PulseEngine({ strategy: 'hybrid', semantic })` consults your `SemanticComparator` only for rewording that no value
  explains, and falls back to the deterministic result if it fails.

**Plugins**

```ts
pulse.use({
  name: 'store-noise',
  ignoreSelectors: ['.recommendations'],
  noiseFilters: [(text) => text.replace(/PROMO-\w+/g, 'PROMO')],
  comparators: [({ previous, current }) => []], // return extra changes; the engine scores them
});
```

At most 50 changes are returned. When there are more, the last one has `details.kind === 'more_changes'` and a `count`.

HTML nested more than 512 levels deep throws `UNSUPPORTED_DOCUMENT`. Invalid input throws `PulseEngineError` with a `code`. A failing plugin comparator is reported in `result.ignored`.
