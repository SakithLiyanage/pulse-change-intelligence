/** Typed configuration from environment variables. No secrets have defaults. */
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  /** Interface to listen on. Defaults to this machine only, except in production (containers need 0.0.0.0). */
  HOST: z.string().min(1).optional(),
  /** api: HTTP only · worker: scheduler + workers only · all: both (local development). */
  PULSE_ROLE: z.enum(['api', 'worker', 'all']).default('all'),
  /** postgres://… for PostgreSQL. Omit to use embedded PGlite at PULSE_DATA_DIR (local only). */
  DATABASE_URL: z.string().optional(),
  PULSE_DATA_DIR: z.string().default('.pulse-data'),
  /** Origin of the dashboard, used for CSRF origin checks and CORS. */
  WEB_ORIGIN: z.string().url().default('http://localhost:5180'),
  /** Absolute path of a built dashboard to serve from the API (single-origin deployments). */
  WEB_DIST_DIR: z.string().optional(),
  /** Express "trust proxy": addresses/subnets of your reverse proxy, so rate limits see the real client IP. */
  TRUST_PROXY: z.string().default('loopback'),
  /** Shown in the privacy policy at /privacy: who runs this server, and where to write to them. */
  OPERATOR_NAME: z.string().max(200).optional(),
  CONTACT_EMAIL: z.string().email().optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),

  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(250).default(5000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  WORKER_POLL_MS: z.coerce.number().int().min(100).default(1000),
  JOB_LEASE_SECONDS: z.coerce.number().int().min(10).default(120),
  /** Minimum interval in minutes a monitor may be checked. Lower values exist for tests. */
  MIN_INTERVAL_MINUTES: z.coerce.number().int().min(1).default(15),

  FETCH_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15000),
  FETCH_MAX_BYTES: z.coerce.number().int().min(10_000).default(5 * 1024 * 1024),
  FETCH_MAX_REDIRECTS: z.coerce.number().int().min(0).max(10).default(5),
  FETCH_PER_HOST_DELAY_MS: z.coerce.number().int().min(0).default(2000),
  BOT_USER_AGENT: z.string().default('PulseBot/0.1 (+change-monitoring)'),
  RESPECT_ROBOTS_TXT: bool.default(true),
  /** Render pages that need JavaScript in headless Chromium (Playwright's Chromium, Chrome or Edge). */
  BROWSER_RENDERING: bool.default(true),
  BROWSER_EXECUTABLE: z.string().min(1).optional(),
  /** Keep on. Containers without user namespaces cannot use it; see docs/DEPLOYMENT.md. */
  BROWSER_SANDBOX: bool.default(true),
  /** DEVELOPMENT ONLY: allow monitoring localhost / private networks (cloud metadata stays blocked). */
  ALLOW_PRIVATE_NETWORK_TARGETS: bool.default(false),

  /** OpenAI-compatible endpoint (OpenAI, Ollama, LM Studio, vLLM…). AI is off when unset. */
  AI_BASE_URL: z.string().url().optional(),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).default(20000),
  AI_DAILY_REQUESTS_PER_USER: z.coerce.number().int().min(0).default(50),

  SMTP_URL: z.string().optional(),
  /** "smtp" sends via SMTP_URL; "log" writes emails to the structured log (development). */
  EMAIL_TRANSPORT: z.enum(['smtp', 'log', 'none']).default('none'),
  EMAIL_FROM: z.string().default('PULSE <alerts@pulse.invalid>'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Record<keyof AppConfig, string>> = {}): AppConfig {
  // "AI_MODEL=" in .env, or a variable Docker Compose passes on empty, means "not set".
  const given = Object.fromEntries(Object.entries({ ...env, ...overrides }).filter(([, v]) => v !== ''));
  const parsed = schema.safeParse(given);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.NODE_ENV === 'production') {
    if (!cfg.DATABASE_URL) throw new Error('DATABASE_URL is required in production (PGlite is for local development only).');
    if (cfg.ALLOW_PRIVATE_NETWORK_TARGETS) throw new Error('ALLOW_PRIVATE_NETWORK_TARGETS must be false in production.');
  }
  if (cfg.EMAIL_TRANSPORT === 'smtp' && !cfg.SMTP_URL) throw new Error('EMAIL_TRANSPORT=smtp requires SMTP_URL.');
  return cfg;
}

export const CONFIG = Symbol('CONFIG');
