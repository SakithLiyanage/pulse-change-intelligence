/**
 * Minimal database abstraction over PostgreSQL (node-postgres) and PGlite (embedded Postgres for
 * local development and tests). Both speak the same SQL with $1-style parameters.
 */
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Logger } from '../common/logger.js';

/** JSON for a jsonb column. PostgreSQL rejects NUL and half emoji, which text cut at a fixed length can contain. */
export const toJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v) => (typeof v === 'string' ? v.replace(/[\uD800-\uDFFF]/gu, '\uFFFD').replaceAll('\u0000', '') : v));

export const isUniqueViolation = (err: unknown) => (err as { code?: string } | null)?.code === '23505';

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly kind: 'postgres' | 'pglite';
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const DB = Symbol('DB');

export async function createDb(opts: { url?: string; dataDir?: string; inMemory?: boolean }): Promise<Db> {
  if (opts.url) {
    const pg = await import('pg');
    const Pool = pg.default?.Pool ?? (pg as unknown as { Pool: typeof import('pg').Pool }).Pool;
    const pool = new Pool({ connectionString: opts.url, max: 10 });
    // A lost connection is an "error" event, which ends the process if nobody listens. The pool reports connections that
    // are idle, but not one in the middle of a transaction; there the next query fails, which is all that has to happen.
    pool.on('error', (err) => new Logger('db').warn('idle connection lost', { err: err.message }));
    pool.on('connect', (client) => client.on('error', () => undefined));
    return {
      kind: 'postgres',
      async query<T>(sql: string, params: unknown[] = []) {
        const r = await pool.query(sql, params as unknown[]);
        return r.rows as T[];
      },
      async tx<T>(fn: (q: Queryable) => Promise<T>) {
        const client = await pool.connect();
        let broken = false;
        try {
          await client.query('BEGIN');
          const result = await fn({
            async query<R>(sql: string, params: unknown[] = []) {
              return (await client.query(sql, params as unknown[])).rows as R[];
            },
          });
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => (broken = true));
          throw err;
        } finally {
          client.release(broken); // true: close it instead of handing it to the next caller
        }
      },
      close: () => pool.end(),
    };
  }

  const { PGlite } = await import('@electric-sql/pglite');
  let db: InstanceType<typeof PGlite>;
  if (opts.inMemory) db = new PGlite();
  else {
    const dir = join(opts.dataDir ?? '.pulse-data', 'pg');
    mkdirSync(dir, { recursive: true });
    db = new PGlite(dir);
  }
  await db.waitReady;
  // PGlite is single-connection: serialize transactions so concurrent callers never interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
  return {
    kind: 'pglite',
    query: <T>(sql: string, params: unknown[] = []) => serialize(async () => (await db.query<T>(sql, params)).rows),
    tx: <T>(fn: (q: Queryable) => Promise<T>) =>
      serialize(() =>
        db.transaction(async (t) =>
          fn({
            async query<R>(sql: string, params: unknown[] = []) {
              return (await t.query<R>(sql, params)).rows;
            },
          }),
        ),
      ),
    close: () => db.close(),
  };
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Apply pending *.sql migrations in filename order, each in its own transaction. */
export async function migrate(db: Db, log: (msg: string) => void = () => undefined): Promise<string[]> {
  // API and worker may start together. Even IF NOT EXISTS fails when two sessions create the same table at once.
  const lock = 'SELECT pg_advisory_xact_lock(727401)';
  await db.tx(async (q) => {
    await q.query(lock);
    await q.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  });
  const applied = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).map((r) => r.name));
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const didRun = await db.tx(async (q) => {
      await q.query(lock); // only one of them applies a given migration
      if ((await q.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file])).length) return false;
      for (const statement of splitSql(sql)) await q.query(statement);
      await q.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      return true;
    });
    if (!didRun) continue;
    log(`applied migration ${file}`);
    ran.push(file);
  }
  return ran;
}

/** Split on semicolons at end of line, ignoring comment lines. Migrations avoid procedural bodies. */
function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}
