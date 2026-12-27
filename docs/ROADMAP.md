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

**Not tried against the real service:** an AI provider, an SMTP server, Slack, Discord, a standalone PostgreSQL server and
the Docker image. Each is covered by tests with a stand-in only, or not at all (Docker).

**Open advisories:** `npm audit` lists parse5, domutils and css-what, which cheerio 1.2.0 (the latest) depends on. The
engine's nesting limit and surrogate cleanup avoid the parse5 crash and the deep-nesting problems. Update cheerio when a
fixed release appears.

**Known limits:** a very large page (about 40,000 paragraphs) can occupy the worker for several seconds. Dates such as 03/04/2027 are read as month/day. Text heuristics are English only. Snapshots of changed
pages are kept until the account is deleted.
