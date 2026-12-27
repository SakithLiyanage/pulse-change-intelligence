# 0001: Embedded PostgreSQL for development

**Decision.** Without `DATABASE_URL`, the API runs PGlite (PostgreSQL 16 compiled to WebAssembly). Production refuses to
start without `DATABASE_URL`.

**Why.** The project runs and tests with only Node installed, using the same SQL and migrations as production.

**Consequences.** PGlite allows a single process and connection, so locally the API and workers share a process
(`PULSE_ROLE=all`) and real lock contention is not exercised by the tests.
