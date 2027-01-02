import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createDb, migrate, type Db } from '../src/database/db.js';
import { MemoryBlobStore } from '../src/pipeline/blob-store.js';
import { PipelineService } from '../src/pipeline/pipeline.service.js';
import type { EmailSender } from '../src/pipeline/notifier.js';
import { Logger } from '../src/common/logger.js';

Logger.silent = true;
export const ORIGIN = 'http://localhost:5173';

export interface Harness {
  app: INestApplication;
  db: Db;
  pipeline: PipelineService;
  blobs: MemoryBlobStore;
  close(): Promise<void>;
}

/**
 * A fresh database: in-memory PGlite, or one of its own on the PostgreSQL server at TEST_DATABASE_URL, whose user must
 * be allowed to create databases. It is dropped again on close.
 */
export async function testDb(): Promise<Db & { url?: string }> {
  const server = process.env.TEST_DATABASE_URL;
  if (!server) return createDb({ inMemory: true });
  const name = `pulse_test_${randomUUID().replaceAll('-', '')}`;
  const onServer = async (sql: string) => {
    const admin = await createDb({ url: server });
    await admin.query(sql).finally(() => admin.close());
  };
  await onServer(`CREATE DATABASE ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  const db = await createDb({ url: url.href });
  return { ...db, url: url.href, close: async () => (await db.close(), await onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)) };
}

/** Real app + real SQL. Background loops are off; tests drive the pipeline. */
export async function createHarness(env: Partial<Record<keyof AppConfig, string>> = {}, email?: EmailSender): Promise<Harness> {
  const config = loadConfig({ NODE_ENV: 'test', PULSE_ROLE: 'api', WEB_ORIGIN: ORIGIN, FETCH_PER_HOST_DELAY_MS: '0', ALLOW_PRIVATE_NETWORK_TARGETS: 'true', BROWSER_SANDBOX: process.env.BROWSER_SANDBOX ?? 'true', ...env } as NodeJS.ProcessEnv);
  const db = await testDb();
  await migrate(db);
  const blobs = new MemoryBlobStore();
  const app = await createApp({ config, db, blobs, email });
  await app.init();
  return { app, db, blobs, pipeline: app.get(PipelineService), close: async () => (await app.close(), await db.close()) };
}

let n = 0;
export async function signUp(h: Harness, name = 'user') {
  const agent = request.agent(h.app.getHttpServer());
  const email = `${name}${++n}@example.test`;
  // Written straight through the service so the register rate limiter does not affect fixtures.
  const { AuthService } = await import('../src/auth/auth.service.js');
  const s = await h.app.get(AuthService).register({ email, password: 'correct-horse-battery', displayName: name }, { ip: 'test' });
  const cookie = `pulse_session=${s.token}`;
  const call = (method: 'get' | 'post' | 'patch' | 'delete', path: string) => agent[method](`/api/v1${path}`).set('Cookie', cookie).set('Origin', ORIGIN);
  return { userId: s.user.id, email, cookie, call };
}

/** A controllable website. */
export class Site {
  html = '<main><p>hello</p></main>';
  status = 200;
  delayMs = 0;
  robots: string | null = null;
  hits = 0;
  headers: Record<string, string> = {};
  private server!: http.Server;
  url = '';

  async start() {
    this.server = http.createServer((req, res) => {
      if (req.url === '/robots.txt') {
        res.statusCode = this.robots === null ? 404 : 200;
        return res.end(this.robots ?? '');
      }
      this.hits++;
      setTimeout(() => {
        res.writeHead(this.status, { 'content-type': 'text/html; charset=utf-8', ...this.headers });
        res.end(this.html);
      }, this.delayMs);
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/page`;
    return this;
  }
  async stop() {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }
}

export const page = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`;

/** Make every schedule due, run the scheduler, then process everything that is queued. */
export async function runCycle(h: Harness) {
  await h.db.query(`UPDATE monitor_schedules SET next_check_at = now() - interval '1 second' - (random() * interval '1 hour')`);
  const enqueued = await h.pipeline.scheduler.tick();
  await h.pipeline.checkWorker.drain();
  await h.pipeline.emailWorker.drain();
  await h.pipeline.webhookWorker.drain();
  return enqueued;
}
