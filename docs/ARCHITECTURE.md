# Architecture

A modular monolith. One codebase runs as `api`, `worker` or `all` (`PULSE_ROLE`).

```
extension ─┐                       ┌─ scheduler → jobs table → check worker
           ├─ REST /api/v1 → API ──┤                             │
dashboard ─┘                       └─ PostgreSQL ← ──────────────┘ → alerts → email and webhook workers / extension pull
```

One check (`apps/api/src/pipeline/check-processor.ts`): fetch → extract and locate the element → store snapshot →
compare → score → explain → notify → move the monitor to the new snapshot.

A page that arrives as an empty shell with scripts, or lacks the watched element, is rendered in Chromium
(`acquisition/browser.ts`). The choice is stored on the monitor: alternating between plain and rendered HTML would look
like changes. If rendering fails the check fails instead of comparing the empty shell. Only a
server with no browser at all keeps using the plain HTML.

## Rules that keep it correct

- **The monitor's snapshot pointer moves last.** Saving a change and alerting are idempotent, so a crash at any earlier
  point repeats the same comparison: alerts are neither lost nor duplicated.
- **Changes are keyed by previous snapshot id**, so retries de-duplicate while a price that flips back and forth is
  reported each time.
- **A failed check is never a change.** Timeouts, missing elements, sign-in walls and robots.txt blocks are errors.
- **Every query is scoped by user id.** Another user's monitor returns 404.
- **Snapshots are stored only when content differs.** Raw HTML goes to blob storage, normalized text to PostgreSQL.

## Security

- **SSRF:** addresses are checked when the socket connects (defeats DNS rebinding), on every redirect. Cloud metadata is
  blocked even in development. See `safe-fetch.ts`.
- **Rendered pages:** the browser has no network of its own. Every request is answered through `safe-fetch.ts`; anything
  that bypasses interception goes to a dead proxy. No frames, WebSockets, service workers, cookies or downloads.
- **Webhooks** use `safe-fetch.ts` without redirects, are signed (HMAC-SHA256 over time and body) and switch off after 20
  failed deliveries. Signing secrets are stored readable, because signing needs them.
- **Email links:** single use, stored as hashes, carried in the URL fragment so they stay out of server logs. A password
  reset signs out every device. Alerts and summaries go to confirmed addresses only.
- **Hostile or huge pages:** parsing stops at 512 levels of nesting, similarity matching has a work limit, and one check
  reports at most 50 changes (the last one counts the rest). See `parse.ts` and `compare.ts` in the engine.
- **Local network:** outside production the API listens on 127.0.0.1 only, unless `HOST` is set.
- **Sessions:** hashed tokens in HttpOnly SameSite cookies plus an Origin check. API keys are hashed, scoped and revocable.
- **AI is optional.** Page text is sent as data, output must match a schema, and the model can only write prose: facts and
  before/after values always come from extraction.
- **Extension:** form values are never read, cookies are never sent, the key is unavailable to content scripts.

## Decisions

- [0001 Embedded PostgreSQL for development](adr/0001-embedded-postgres.md)
- [0002 PostgreSQL job queue instead of Redis and BullMQ](adr/0002-postgres-job-queue.md)
