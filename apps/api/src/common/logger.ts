/** Structured JSON logger. Never pass secrets, cookies, passwords or API keys into `fields`. */
type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const REDACT = /pass(word)?|secret|token|authorization|cookie|api[_-]?key/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = REDACT.test(k) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

export class Logger {
  static level: Level = 'info';
  static silent = false;

  constructor(private readonly scope: string) {}

  private write(level: Level, msg: string, fields?: Record<string, unknown>) {
    if (Logger.silent || ORDER[level] < ORDER[Logger.level]) return;
    const line = JSON.stringify({ t: new Date().toISOString(), level, scope: this.scope, msg, ...(redact(fields) as object) });
    (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(`${line}\n`);
  }

  debug(msg: string, f?: Record<string, unknown>) {
    this.write('debug', msg, f);
  }
  info(msg: string, f?: Record<string, unknown>) {
    this.write('info', msg, f);
  }
  warn(msg: string, f?: Record<string, unknown>) {
    this.write('warn', msg, f);
  }
  error(msg: string, f?: Record<string, unknown>) {
    this.write('error', msg, f);
  }
}
