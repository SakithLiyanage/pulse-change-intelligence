# PULSE

Know what changed. Understand why it matters.

PULSE watches parts of web pages (a price, a deadline, a job list, a paragraph), filters out noise, and explains
meaningful changes with observed facts kept apart from inferences.

## Run it locally

Needs Node 20.11+ (tested on 22). No Docker, PostgreSQL or Redis required: an embedded PostgreSQL is used.

```bash
npm install
cp .env.example .env
npm run build
npm run dev           # API, scheduler and workers on http://localhost:4000
npm run dev:web       # dashboard on http://localhost:5180   (second terminal)
npm run dev:fixture   # a page you can edit, http://localhost:4600   (third terminal, optional)
```

**Extension:** open `chrome://extensions`, turn on Developer mode, choose *Load unpacked* and select
`apps/extension/dist`. In the dashboard open *Developers*, create a connection key and paste it into the extension.

**See a change:** monitor `http://localhost:4600/admissions`, edit the deadline at `http://localhost:4600`, then use
*Check now* (at most once a minute).

**Emails** are printed in the API's console by default (`EMAIL_TRANSPORT=log`), including the links to confirm an address
or reset a password. Set `smtp` to send them.

## Test

```bash
npx playwright install chromium   # once; also used to monitor JavaScript pages
npm test                          # engine, API and extension tests
npm run test:e2e                  # real browser, extension, API and database
```

## Layout

| Path | What it is |
|---|---|
| `packages/change-engine` | Standalone comparison engine (no server dependency) |
| `packages/shared` | API contract: zod schemas and types |
| `apps/api` | NestJS API, scheduler, workers, migrations |
| `apps/web` | React dashboard |
| `apps/extension` | Chrome Manifest V3 extension |
| `tools/` | Editable fixture site and browser E2E test |

See [architecture](docs/ARCHITECTURE.md), [deployment](docs/DEPLOYMENT.md) and [status and roadmap](docs/ROADMAP.md).
