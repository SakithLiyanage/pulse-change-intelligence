# Deployment

```bash
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export DOMAIN=pulse.example.com
export WEB_ORIGIN="https://$DOMAIN"
export OPERATOR_NAME="Your name or company"
export CONTACT_EMAIL=you@example.com
docker compose --profile https up -d --build
```

Point the domain at the server first, and open ports 80 and 443. Caddy then gets and renews the certificate. Keep the
exported values, in a password manager for example: later `docker compose` commands need the same ones.

If you already run a reverse proxy, leave out `--profile https` and point it at `127.0.0.1:4000`. HTTPS is required either
way: session cookies are `Secure` in production, so sign-in does not work over plain HTTP. The database and worker publish
no ports.

- **Privacy:** `/privacy` serves a policy that describes what PULSE stores, with your name and address from `OPERATOR_NAME` and
  `CONTACT_EMAIL`. Read it before other people use your server.
- **Chrome extension:** see [Publishing the extension](CHROME_WEB_STORE.md).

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

These files were written on a machine without Docker. CI builds the image, starts this setup with HTTPS, signs up and checks a
page. A certificate for a real domain has not been tried.
