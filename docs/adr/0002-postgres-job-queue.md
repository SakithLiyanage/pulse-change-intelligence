# 0002: PostgreSQL job queue instead of Redis and BullMQ

**Decision.** Jobs live in a `jobs` table, claimed with `FOR UPDATE SKIP LOCKED` and time-limited leases. The original
specification preferred Redis and BullMQ.

**Why.** Alerts and their email jobs are committed in one transaction, which a separate Redis cannot do. There is one less
service to run, and it could be verified on the development machine, which has no Redis.

**Consequences.** Polling adds up to a second of delay, irrelevant when checks are at least 15 minutes apart. Rate limits and
per-host delays are kept in each process's memory, so running several replicas needs a shared store. All queue access goes
through `queue.ts`, which is where BullMQ would be added.
