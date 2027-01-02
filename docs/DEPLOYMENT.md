# Deployment

```bash
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export WEB_ORIGIN=https://pulse.example.com
docker compose up -d --build
```

The API serves the dashboard on `127.0.0.1:4000`. Put a TLS reverse proxy in front of it: session cookies are `Secure` in
production, so sign-in does not work over plain HTTP. The database and worker publish no ports.

- **Migrations** run at startup, guarded by a lock.
- **Health:** `GET /api/v1/health`. Logs are JSON lines on stdout.
- **Backups:** `docker compose exec postgres pg_dump -U pulse -Fc pulse > pulse.dump`, plus the `blobs` volume. Restore
  with `pg_restore`. Losing blobs loses raw HTML only.
- **Scaling:** run one API replica and one worker until limits move to a shared store (ADR 0002).

- **Email:** set `EMAIL_TRANSPORT=smtp`, `SMTP_URL` and `EMAIL_FROM`. Without it, password reset, address confirmation and
  email alerts are unavailable, and the dashboard says so.
- **AI explanations:** set `AI_BASE_URL` and `AI_MODEL`, and `AI_API_KEY` if the endpoint needs one.
- **JavaScript pages** are off in Docker by default. They load untrusted sites in Chromium, whose sandbox needs user
  namespaces that Docker's default seccomp profile blocks. Set `BROWSER_RENDERING=true` and give the worker a seccomp
  profile that allows them. `BROWSER_SANDBOX=false` also works, but then only the container isolates a hostile page.

These files were written on a machine without Docker, so the image and compose file have not been run
yet. The same setup without Docker (production mode, PostgreSQL 16, separate API and worker) has. CI builds the image.
