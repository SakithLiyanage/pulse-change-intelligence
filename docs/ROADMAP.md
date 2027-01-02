# Status and roadmap

**Working and tested:** accounts, extension picker, all monitor types, scheduling and retries, change detection and scoring,
template explanations, change review and feedback, timeline, collections, in-app / browser / email alerts, quiet hours,
Slack / Discord / signed webhooks, daily and weekly summaries, insights, keyword rules, JavaScript pages, email confirmation,
password reset, session management, API keys, data export, account deletion, dark and light themes.

**Not built yet**

| Item | Note |
|---|---|
| Pages behind sign-in | Reported as "Sign-in required". |
| Billing, admin roles, S3 storage | Interfaces only (`BlobStore`, `users.role`). |

**Tried for real:** PostgreSQL 16 (the whole API test suite, and the API and worker as separate production processes,
including a database restart while they run) and a public HTTPS page. Email was sent over SMTP to a local test server.

**Not tried against the real service:** an AI provider, a hosted email provider, Slack and Discord. Each is
covered by tests with a stand-in only. The Docker setup runs in CI only, and the extension is not in the Chrome Web Store yet.

**Open advisories:** `npm audit` lists parse5, domutils and css-what, which cheerio 1.2.0 (the latest) depends on. The
engine's nesting limit and surrogate cleanup avoid the parse5 crash and the deep-nesting problems. Update cheerio when a
fixed release appears.

**Known limits:** a very large page (about 40,000 paragraphs) can occupy the worker for several seconds. Dates such as 03/04/2027 are read as month/day. Text heuristics are English only. Snapshots
that belong to a change are kept until the account is deleted; others, finished jobs and expired sessions are removed after
30 days, and security records after a year. Deleted monitors are erased after 30 days. Switching a page between plain and JavaScript reading starts from a new first snapshot, so an edit made in between
is not reported. At most five explanations per check are written by AI; the rest use the built-in wording.
