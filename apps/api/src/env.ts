import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Load KEY=VALUE lines from .env (cwd, then repo root) without overriding real environment variables. */
export function loadDotEnv() {
  for (const file of [resolve('.env'), resolve('../../.env')]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      const key = m[1]!;
      const value = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
      if (process.env[key] === undefined) process.env[key] = value;
    }
    return;
  }
}
