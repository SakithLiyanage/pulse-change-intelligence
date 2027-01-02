<div align="center">

<img src="apps/web/public/icon.svg" width="72" alt="PULSE logo">

# PULSE

**Know what changed. Understand why it matters.**

PULSE watches a price, a deadline, a job list or a paragraph on a web page,<br>
ignores the noise, and tells you when the meaning changes.

[![CI](https://github.com/SakithLiyanage/pulse-change-intelligence/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/SakithLiyanage/pulse-change-intelligence/actions/workflows/ci.yml)
![Node 20.18+](https://img.shields.io/badge/node-20.18%2B-6d5ae6)
![TypeScript](https://img.shields.io/badge/TypeScript-5-6d5ae6)
![Chrome extension](https://img.shields.io/badge/Chrome-Manifest%20V3-6d5ae6)

[Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works) · [API](#api) · [Configuration](#configuration) · [Status](#project-status)

<img src="docs/images/landing.png" alt="PULSE landing page with the headline Know what changed. Understand why it matters.">

</div>

## Why PULSE

Most page monitors compare text, so a new advert, a view counter or "Updated 5 minutes ago" sets them off. PULSE
compares meaning. Given these two versions of a page:

| Yesterday | Today |
|---|---|
| Applications close on January 20. | Final application deadline: January 15. |

it reports one change:

> **Deadline moved earlier by 5 days: January 20, 2027 → January 15, 2027.**

It also says what it saw on the page, what that might mean, and why it gave the change its importance rating. What was
seen and what is inferred are always shown separately.

<img src="docs/images/live-demo.png" alt="Live demo comparing two versions of an admissions page and reporting that the deadline moved earlier by 5 days">

The demo on the landing page runs the real engine in your browser. Edit either side and watch the result change.

## Features

### See what needs your attention

The overview opens with the changes you haven't reviewed, upcoming deadlines and the health of your latest checks.

<img src="docs/images/overview.png" alt="Overview with four changes to review, a chart of the latest checks, upcoming deadlines and monitors">

### Understand each change

Every change has a before and after, a plain explanation, a full text comparison and a score out of 100 with its reasons.
Mark it as important, not important, resolved or a false positive. Repeated answers raise or lower the importance of
similar changes on that monitor.

<img src="docs/images/change-detail.png" alt="Change page showing before and after text, what it means, review buttons and an importance score of 92 out of 100">

### Find anything quickly

Search and filter changes by review state, importance, kind, monitor and date. Active filters can be removed one at a
time, and they stay in the page address, so a filtered view can be bookmarked. Press <kbd>/</kbd> to search the list or
<kbd>Ctrl</kbd> <kbd>K</kbd> to jump to any monitor.

<img src="docs/images/changes-filters.png" alt="Changes page with review tabs, search, filters and a removable Last 7 days tag">

### Follow a value over time

Each monitor keeps its current value, check history and changes. Price monitors also draw a price history.

<img src="docs/images/monitor-price.png" alt="Price monitor showing the current price, recent checks and a price history chart">

### Pick it straight from the page

With the Chrome extension, click the part of a page you care about, choose what to look for and how often to check.

<img src="docs/images/extension-picker.png" alt="Chrome extension panel for monitoring a highlighted admissions deadline">

### Light, dark and mobile

<table>
  <tr>
    <td width="66%"><img src="docs/images/overview-light.png" alt="Overview in the light theme"></td>
    <td width="17%"><img src="docs/images/mobile-overview.png" alt="Overview on a phone"></td>
    <td width="17%"><img src="docs/images/mobile-changes.png" alt="Filtered changes on a phone"></td>
  </tr>
</table>

### Everything included

| Area | What you get |
|---|---|
| **Monitor types** | General, price, deadline, job, documentation and research |
| **What to watch** | A whole page or one element, including pages built with JavaScript |
| **Schedule** | Every 15 minutes up to once a week, with retries |
| **Tuning** | Sensitivity, importance, keywords to require or ignore, and parts of a page to skip |
| **Alerts** | In the app, browser, email, Slack, Discord and signed webhooks, with quiet hours |
| **Summaries** | Daily and weekly digests, plus insights |
| **Organising** | Collections, timeline, search and filters |
| **Account** | Email confirmation, password reset, session management, data export and account deletion |
| **Optional AI** | Clearer explanations from any OpenAI-compatible endpoint, such as Ollama. Off by default. |

## Quick start

You need [Node.js](https://nodejs.org) 20.18.1 or newer. Docker, PostgreSQL and Redis are **not** required, because
development uses an embedded PostgreSQL.

```bash
git clone https://github.com/SakithLiyanage/pulse-change-intelligence.git
cd pulse-change-intelligence
npm install
cp .env.example .env
npm run build
```

Then start each part in its own terminal:

| Command | What it starts | Address |
|---|---|---|
| `npm run dev` | API, scheduler and workers | http://localhost:4000 |
| `npm run dev:web` | Dashboard | http://localhost:5180 |
| `npm run dev:fixture` | Example site you can edit (optional) | http://localhost:4600 |

Open http://localhost:5180 and create an account.

> [!NOTE]
> Emails are not sent in development. They are printed in the API's terminal, including the links to confirm an address
> or reset a password.

### See your first change

1. Start the example site with `npm run dev:fixture`.
2. In the dashboard, add a monitor for `http://localhost:4600/admissions` and choose the deadline type.
3. Wait for the first check. It records what the page says now.
4. Open http://localhost:4600, change the deadline and save.
5. Choose **Check now** on the monitor. You can do this once a minute.

The example site also changes an advert, a view counter and its class names on every load, so you can see PULSE ignore them.

### Install the Chrome extension

1. Run `npm run build` if you haven't already.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and select `apps/extension/dist`.
4. In the dashboard, open **Developers** and create a connection key.
5. Paste the key into the extension.

Click the extension, or press <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>P</kbd>, to pick something on a page.

## How it works

<img src="docs/images/signal.png" alt="Prices, deadlines, job lists, docs and research flow into PULSE, which alerts the browser, email, Slack, Discord and webhooks">

```mermaid
flowchart LR
  E[Chrome extension] --> A[REST API]
  W[Dashboard] --> A
  A <--> D[(PostgreSQL)]
  S[Scheduler] --> D
  D --> K[Check worker]
  K --> F[Fetch and extract]
  F --> C[Change engine]
  C --> D
  D --> N[Alert workers]
  N --> O[Email, Slack, Discord, webhooks]
```

Each check does the following:

1. **Fetch** the page. If it needs JavaScript, open it in headless Chromium.
2. **Find** the watched element, even if the page's markup has moved around.
3. **Extract** text, prices, dates, numbers and states such as "sold out".
4. **Compare** with the last version, leaving out timestamps, counters and other noise.
5. **Score** the change from 0 to 100 and explain it.
6. **Alert** you on the channels you turned on.

A failed check is never reported as a change. Timeouts, missing elements and sign-in walls are shown as errors.

### Built with

| Part | Technology |
|---|---|
| API and workers | NestJS 11, TypeScript, PostgreSQL, with the job queue in the database |
| Dashboard | React 18, Vite 6, React Router 7, hand-written CSS and canvas animation |
| Extension | Chrome Manifest V3 |
| Change engine | Standalone TypeScript package that runs in Node and the browser |
| Tests | Vitest and Playwright |

### Project layout

```
apps/
  api/            API, scheduler, workers and database migrations
  web/            Dashboard and landing page
  extension/      Chrome extension
packages/
  change-engine/  Comparison engine, usable on its own
  shared/         Request schemas and types shared by all apps
tools/
  fixture-site/   Example site you can edit
  e2e/            End-to-end browser test
docs/             Architecture, deployment, roadmap and decisions
```

## API

Create a key under **Developers** in the dashboard and send it as a bearer token. Addresses start with `/api/v1`.

```bash
curl http://localhost:4000/api/v1/monitors \
  -H "Authorization: Bearer $PULSE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"Grad admissions","url":"https://example.edu/admissions","type":"deadline","intervalMinutes":60}'
```

| Endpoint | Scope | What it does |
|---|---|---|
| `GET /monitors` | `monitors:read` | List monitors |
| `POST /monitors` | `monitors:write` | Create a monitor |
| `GET /monitors/:id` | `monitors:read` | Read one monitor |
| `PATCH /monitors/:id`, `DELETE /monitors/:id` | `monitors:write` | Edit or delete a monitor |
| `POST /monitors/:id/check` | `monitors:write` | Queue a check, once per minute |
| `GET /monitors/:id/checks` | `monitors:read` | Recent checks |
| `GET /changes` | `monitors:read` | List changes. Filters include `q`, `days`, `monitorId`, `level`, `category` and `status` |
| `GET /changes/:id` | `monitors:read` | One change with its comparison and explanation |
| `POST /changes/:id/feedback` | `monitors:write` | Record your review |
| `GET /notifications` | `notifications:read` | List alerts and their delivery state |

### Webhooks

JSON webhooks carry an `X-Pulse-Signature` header. Check it before trusting a request:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

// header: the X-Pulse-Signature value, body: the raw request body
function fromPulse(header, body, secret) {
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) ?? [];
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(t + "." + body).digest();
  return timingSafeEqual(Buffer.from(v1, "hex"), expected);
}
```

### Use the engine on its own

`@pulse/change-engine` needs no server. It isn't published to npm, so use it from inside this repository.

```ts
import { PulseEngine } from '@pulse/change-engine';

const pulse = new PulseEngine();
const { changes } = await pulse.compare({
  previous: { html: '<p>Applications close on January 20.</p>' },
  current: { html: '<p>Final deadline: January 15.</p>' },
  context: { type: 'deadline', importance: 'high' },
});

changes[0].category;               // "deadline_change"
changes[0].details.deltaDays;      // -5
pulse.explain(changes[0]).summary; // "Deadline moved earlier by 5 days: …"
```

See the [engine README](packages/change-engine/README.md) for plugins, sensitivity and custom comparators.

## Configuration

Settings are environment variables, read from `.env` in development. The most useful ones are:

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | embedded database | PostgreSQL address. Required in production. |
| `PULSE_ROLE` | `all` | `api`, `worker`, or `all` for both in one process |
| `WEB_ORIGIN` | `http://localhost:5180` | Address of the dashboard |
| `EMAIL_TRANSPORT` | `none` (`log` in `.env.example`) | `smtp` sends email, `log` prints it, `none` turns it off |
| `SMTP_URL`, `EMAIL_FROM` | none, placeholder | Mail server and sender. `smtp` needs `SMTP_URL`. |
| `BROWSER_RENDERING` | `true` | Open JavaScript pages in Chromium |
| `RESPECT_ROBOTS_TXT` | `true` | Follow each site's robots.txt |
| `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY` | off | Optional OpenAI-compatible endpoint |
| `ALLOW_PRIVATE_NETWORK_TARGETS` | `false` (`true` in `.env.example`) | Development only: allow monitoring `localhost` |

> [!IMPORTANT]
> If you turn on AI, the text around each detected change is sent to the endpoint you configure.

[`config.ts`](apps/api/src/config.ts) lists every setting.

## Tests

```bash
npx playwright install chromium   # once
npm test                          # engine, API and extension
npm run test:e2e                  # builds, then runs the full flow in a real browser
npm run typecheck
```

The end-to-end test picks an element with the real extension, edits the page, and follows the change to a browser
notification. GitHub Actions runs everything above and builds the Docker image on each push to `main` and each pull request.

## Deployment

```bash
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export WEB_ORIGIN=https://pulse.example.com
docker compose up -d --build
```

This starts PostgreSQL, the API with the dashboard, and a worker. Put an HTTPS reverse proxy in front of port 4000, because
sign-in needs HTTPS in production. The [deployment guide](docs/DEPLOYMENT.md) covers email, backups and JavaScript pages.

> [!NOTE]
> CI starts this setup on every change. It has not run on a public domain yet.

## Security and privacy

- **Monitored pages can't reach your network.** Private addresses are blocked in production, on every redirect.
- **The extension stays out of your accounts.** It never reads form values or sends cookies.
- **Secrets are protected.** Passwords, sessions and API keys are stored as hashes, and API keys have limited scopes.
- **The privacy policy matches the code.** Every server serves it at `/privacy`.
- **AI can't invent facts.** Before and after values always come from the page itself.

More detail is in the [architecture guide](docs/ARCHITECTURE.md#security).

## Project status

The features above work and are tested. These limits are worth knowing:

- **Not built:** monitoring pages behind a sign-in, billing, admin roles and S3 storage.
- **Tested only with stand-ins:** AI providers, hosted email, Slack and Discord.
- **Language:** noise and meaning rules are written for English pages.
- **Dates:** a date such as 03/04/2027 is read as month/day.

The [roadmap](docs/ROADMAP.md) has the full list.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Deployment](docs/DEPLOYMENT.md)
- [Publishing the extension](docs/CHROME_WEB_STORE.md)
- [Status and roadmap](docs/ROADMAP.md)
- [Change engine](packages/change-engine/README.md)
- Decisions: [embedded PostgreSQL](docs/adr/0001-embedded-postgres.md), [PostgreSQL job queue](docs/adr/0002-postgres-job-queue.md)

<sub>Dashboard screenshots use sample data.</sub>
