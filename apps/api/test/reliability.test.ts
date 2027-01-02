/** Regressions: each test here describes something that used to lose data, raise a false alert or hang. */
import { gzipSync } from 'node:zlib';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createDb, migrate } from '../src/database/db.js';
import { createHarness, ORIGIN, page, runCycle, signUp, Site, testDb, type Harness } from './helpers.js';
import { classifyAddress, safeFetch } from '../src/pipeline/acquisition/safe-fetch.js';
import { RobotsRules } from '../src/pipeline/acquisition/acquirer.js';
import { quietHoursRelease } from '../src/pipeline/notifier.js';
import { createEmailSender } from '../src/pipeline/pipeline.service.js';
import { enqueue, Worker } from '../src/pipeline/queue.js';
import { Scheduler } from '../src/pipeline/scheduler.js';
import type { Db } from '../src/database/db.js';

let h: Harness;
let site: Site;
beforeAll(async () => { h = await createHarness({ FETCH_TIMEOUT_MS: '3000', BROWSER_RENDERING: 'false' }); });
afterAll(() => h.close());
beforeEach(async () => { site = await new Site().start(); });
afterEach(async () => {
  await h.db.query(`UPDATE monitors SET status = 'disabled'`);
  await site.stop();
});

type User = Awaited<ReturnType<typeof signUp>>;
const create = async (u: User, extra: object = {}) => {
  const res = await u.call('post', '/monitors').send({ name: 'Watch', url: site.url, type: 'general', ...extra });
  expect(res.status).toBe(201);
  return res.body.id as string;
};
const changesOf = async (u: User, id: string) => (await u.call('get', `/monitors/${id}/changes`)).body.items as Array<Record<string, any>>;
const monitor = async (u: User, id: string) => (await u.call('get', `/monitors/${id}`)).body;
const lastRun = async (u: User, id: string) => (await u.call('get', `/monitors/${id}/checks`)).body[0];

describe('pages that are not what they seem', () => {
  it('stores pages whose text is cut in the middle of an emoji', async () => {
    const u = await signUp(h);
    const filler = `a${'🔥'.repeat(400)}`;
    site.html = page(`<main><p>${filler} $49</p><p>First</p></main>`);
    const id = await create(u);
    await runCycle(h);
    expect(await lastRun(u, id)).toMatchObject({ status: 'baseline' });
    site.html = page(`<main><p>${filler} $49</p><p>Something else entirely</p></main>`);
    await runCycle(h);
    expect(await lastRun(u, id)).toMatchObject({ status: 'changed' });
  });

  it('treats an empty response as a failed check, not as removed content', async () => {
    const u = await signUp(h);
    site.html = page('<main><p>Applications close on January 20.</p></main>');
    const id = await create(u, { type: 'deadline' });
    await runCycle(h);
    site.html = '';
    await runCycle(h);
    expect(await changesOf(u, id)).toEqual([]);
    expect(await lastRun(u, id)).toMatchObject({ status: 'failed', errorCode: 'EMPTY_PAGE' });
    site.html = page('<main><p>Applications close on January 20.</p></main>');
    await h.db.query(`UPDATE jobs SET status = 'cancelled' WHERE status = 'queued'`);
    await runCycle(h);
    expect(await lastRun(u, id)).toMatchObject({ status: 'unchanged' });
  });

  it('recognizes a redirect to a sign-in form', async () => {
    const u = await signUp(h);
    const server = http.createServer((req, res) => {
      if (req.url === '/robots.txt') return void res.writeHead(404).end();
      if (req.url === '/page') return void res.writeHead(302, { location: '/account/login?next=%2Fpage' }).end();
      res.writeHead(200, { 'content-type': 'text/html' }).end(page('<form><p>Please sign in to continue</p><input type="email"><input type="password"></form>'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const id = await create(u, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/page` });
    await runCycle(h);
    server.close();
    expect(await monitor(u, id)).toMatchObject({ status: 'auth_required', currentValue: null });
  });

  it('reports a dropped compressed download at once instead of waiting for the timeout', async () => {
    const body = gzipSync(Buffer.from(page(`<p>${Array.from({ length: 5000 }, () => Math.random()).join(' ')}</p>`)));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(body.length) });
      res.write(body.subarray(0, 2000), () => setTimeout(() => res.destroy(), 30));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const started = Date.now();
    await expect(safeFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { timeoutMs: 5000, maxBytes: 1e6, maxRedirects: 0, userAgent: 't', allowPrivateNetwork: true })).rejects.toMatchObject({ code: 'NETWORK' });
    expect(Date.now() - started).toBeLessThan(2000);
    server.close();
  });
});

describe('changing how a page is read', () => {
  it('does not report newly skipped parts as removed, and still sees real edits', async () => {
    const u = await signUp(h);
    site.html = page('<main><p>The library is open.</p><div class="related"><p>Read also: ten tips for students</p></div></main>');
    const id = await create(u);
    await runCycle(h);
    await u.call('patch', `/monitors/${id}`).send({ ignoreSelectors: ['.related'] });
    await runCycle(h);
    expect(await changesOf(u, id)).toEqual([]);
    expect((await monitor(u, id)).currentValue).toBe('The library is open.');

    await u.call('patch', `/monitors/${id}`).send({ ignoreSelectors: [] });
    site.html = page('<main><p>The library is closed for renovation until further notice.</p><div class="related"><p>Read also: ten tips for students</p></div></main>');
    await runCycle(h);
    const changes = await changesOf(u, id);
    expect(changes.length).toBeGreaterThan(0);
    expect(JSON.stringify(changes)).not.toContain('ten tips');
  });

  it('starts over when a page is rendered differently, because the two versions are not comparable', async () => {
    const u = await signUp(h);
    const processor = h.pipeline.processor as unknown as { acquirer: { acquire: unknown } };
    const real = processor.acquirer;
    let rendered = false;
    processor.acquirer = { acquire: async (url: string) => ({ html: page(rendered ? '<main><p>Plain text</p><p>Added by a script</p></main>' : '<main><p>Plain text</p></main>'), finalUrl: url, status: 200, contentType: 'text/html', bytes: 10, rendered }) };
    try {
      const id = await create(u);
      await runCycle(h);
      rendered = true;
      await runCycle(h);
      expect(await changesOf(u, id)).toEqual([]);
      expect(await lastRun(u, id)).toMatchObject({ status: 'baseline' });
    } finally {
      processor.acquirer = real as never;
    }
  });
});

describe('learning from reviews', () => {
  const flip = async (u: User, id: string, text: string) => {
    site.html = page(`<main><p>${text}</p></main>`);
    await runCycle(h);
    return (await changesOf(u, id))[0]!;
  };

  it('counts the latest answer per change, not every click', async () => {
    const u = await signUp(h);
    site.html = page('<main><p>Price: $100</p></main>');
    const id = await create(u, { type: 'price' });
    await runCycle(h);
    const first = await flip(u, id, 'Price: $90');
    for (const verdict of ['not_important', 'false_positive']) await u.call('post', `/changes/${first.id}/feedback`).send({ verdict });
    const second = await flip(u, id, 'Price: $80');
    expect(second.importanceFactors.join()).not.toContain('lowered');
  });

  it('raises the level together with the score', async () => {
    const u = await signUp(h);
    site.html = page('<main><p>Price: $100</p></main>');
    const id = await create(u, { type: 'price' });
    await runCycle(h);
    for (const p of [88, 77]) await u.call('post', `/changes/${(await flip(u, id, `Price: $${p}`)).id}/feedback`).send({ verdict: 'important' });
    const raised = await flip(u, id, 'Price: $60');
    expect(raised.importanceFactors.join()).toContain('raised');
    const s = raised.importanceScore;
    expect(s).toBeGreaterThanOrEqual(80);
    expect(raised.importanceLevel).toBe('critical');
  });
});

describe('requests', () => {
  it('answers malformed input with a client error', async () => {
    const u = await signUp(h);
    const http = h.app.getHttpServer();
    const broken = await request(http).post('/api/v1/monitors').set('Cookie', u.cookie).set('Origin', ORIGIN).set('content-type', 'application/json').send('{"name":');
    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe('BAD_REQUEST');
    const unknown = await request(http).get('/api/v1/no-such-thing').set('Cookie', u.cookie);
    expect([unknown.status, unknown.body.error.code]).toEqual([404, 'NOT_FOUND']);
    const huge = await request(http).post('/api/v1/monitors').set('Cookie', u.cookie).set('Origin', ORIGIN).send({ name: 'x'.repeat(300_000) });
    expect(huge.status).toBe(413);
    expect((await u.call('post', '/monitors').send({ name: 'nul\u0000', url: site.url })).status).toBe(400);
    expect((await u.call('get', '/monitors?q=%00')).status).toBe(400);
    const odd = await u.call('post', '/monitors').send({ name: 'x', url: site.url, mode: 'element', fingerprint: { selector: 'p', textSample: 'cut \ud83d' } });
    expect(odd.status).toBe(201);
  });

  it('answers a registration race with a conflict', async () => {
    const { AuthService } = await import('../src/auth/auth.service.js');
    const auth = h.app.get(AuthService);
    const input = { email: 'race@example.test', password: 'correct-horse-battery', displayName: 'r' };
    const results = await Promise.allSettled([auth.register(input, { ip: 't' }), auth.register(input, { ip: 't' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'EMAIL_TAKEN' });
  });

  it('pages through activity without skipping events saved at the same moment', async () => {
    const u = await signUp(h);
    await h.db.query(
      `INSERT INTO activity_events (id, user_id, kind, message, created_at) SELECT gen_random_uuid(), $1, 'monitor.updated', 'e' || i, timestamptz '2027-01-01 00:00:00.123456' FROM generate_series(1, 150) i`,
      [u.userId],
    );
    const first = (await u.call('get', '/activity')).body;
    const second = (await u.call('get', `/activity?before=${encodeURIComponent(first.nextCursor)}`)).body;
    expect(new Set([...first.items, ...second.items].map((i: { id: string }) => i.id)).size).toBe(150);
  });

  it('charts the newest prices once there are many', async () => {
    const u = await signUp(h);
    const id = await create(u, { type: 'price' });
    await h.db.query(
      `INSERT INTO monitor_snapshots (id, monitor_id, storage_key, sha256, byte_size, final_url, http_status, locate_strategy, locate_confidence, captured_at)
       SELECT gen_random_uuid(), $1, 'k', 's', 1, 'u', 200, 'full_page', 1, now() - make_interval(hours => 600 - i) FROM generate_series(1, 520) i`,
      [id],
    );
    await h.db.query(
      `INSERT INTO extracted_content (id, snapshot_id, text, content_hash, structure_hash, data)
       SELECT gen_random_uuid(), id, 't', 'c', 's', json_build_object('prices', json_build_array(json_build_object('amount', rank() OVER (ORDER BY captured_at), 'currency', 'USD')))::jsonb FROM monitor_snapshots WHERE monitor_id = $1`,
      [id],
    );
    const points = (await u.call('get', `/monitors/${id}/history`)).body as Array<{ value: number }>;
    expect(points.at(-1)!.value).toBe(520);
    expect(points[0]!.value).toBeLessThan(points.at(-1)!.value);
  });
});

describe('workers', () => {
  const opts = { concurrency: 1, pollMs: 50, leaseSeconds: 30, timeoutMs: 1000 };

  it('survives the database failing while a result is recorded', async () => {
    const rejections: unknown[] = [];
    const onReject = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onReject);
    let down = false;
    const flaky: Db = { ...h.db, query: (sql, params) => (down ? Promise.reject(new Error('connection lost')) : h.db.query(sql, params)) };
    await enqueue(h.db, 'flaky', {});
    const worker = new Worker(flaky, 'flaky', async () => { down = true; }, opts);
    worker.start();
    await new Promise((r) => setTimeout(r, 400));
    down = false;
    await worker.stop();
    await new Promise((r) => setTimeout(r, 50));
    process.off('unhandledRejection', onReject);
    expect(rejections).toEqual([]);
  });

  it('retries an unexpected error instead of giving up at once', async () => {
    const id = await enqueue(h.db, 'odd', {});
    await new Worker(h.db, 'odd', async () => { throw new Error('connection terminated'); }, opts).drain();
    const [job] = await h.db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM jobs WHERE id = $1`, [id]);
    expect(job).toMatchObject({ status: 'queued', attempts: 1 });
  });

  it('closes check runs that a crashed worker left open', async () => {
    const u = await signUp(h);
    const id = await create(u);
    await runCycle(h);
    await h.db.query(`INSERT INTO monitor_check_runs (id, monitor_id, status, started_at) VALUES (gen_random_uuid(), $1, 'running', now() - interval '1 hour')`, [id]);
    await runCycle(h);
    const runs = (await u.call('get', `/monitors/${id}/checks`)).body as Array<{ status: string }>;
    expect(runs.map((r) => r.status)).toEqual(['unchanged', 'baseline', 'failed']);
  });

  it('cleans up finished jobs, old links and snapshots nothing refers to', async () => {
    const u = await signUp(h);
    site.html = page('<main><p>One</p></main>');
    const id = await create(u);
    await runCycle(h);
    site.html = page('<main><p>Two is different</p></main>');
    await runCycle(h);
    await h.db.query(
      `INSERT INTO monitor_snapshots (id, monitor_id, storage_key, sha256, byte_size, final_url, http_status, locate_strategy, locate_confidence, captured_at)
       VALUES (gen_random_uuid(), $1, 'monitors/orphan/a.html.gz', 's', 1, 'u', 200, 'full_page', 1, now() - interval '60 days')`,
      [id],
    );
    await h.blobs.put('monitors/orphan/a.html.gz', Buffer.from('x'));
    await h.db.query(`UPDATE monitor_snapshots SET captured_at = now() - interval '60 days' WHERE monitor_id = $1`, [id]);
    await h.db.query(`UPDATE jobs SET finished_at = now() - interval '60 days' WHERE status = 'succeeded'`);
    await h.pipeline.housekeeping.run();
    expect(await h.db.query(`SELECT 1 FROM jobs WHERE status = 'succeeded'`)).toEqual([]);
    expect(await h.db.query(`SELECT 1 FROM monitor_snapshots WHERE monitor_id = $1`, [id])).toHaveLength(2);
    expect(await h.blobs.get('monitors/orphan/a.html.gz')).toBeNull();
    const [change] = await changesOf(u, id);
    expect((await u.call('get', `/changes/${change!.id}`)).body.previousText).toBe('One');
  });
});

describe('units', () => {
  it('matches hostile robots.txt patterns in linear time', () => {
    const started = Date.now();
    const rules = RobotsRules.parse(`User-agent: *\nDisallow: /${'*a'.repeat(30)}*b`, 'pulsebot');
    expect(rules.isAllowed(`/${'a'.repeat(1500)}`)).toBe(true);
    expect(Date.now() - started).toBeLessThan(200);
    const more = RobotsRules.parse('User-agent:\nDisallow: /\n\nUser-agent: *\nDisallow: /*.pdf$\nDisallow: /a*b*c', 'pulsebot');
    expect(more.isAllowed('/x.pdf')).toBe(false);
    expect(more.isAllowed('/x.pdf?y')).toBe(true);
    expect(more.isAllowed('/aXXbYYcZZ')).toBe(false);
    expect(more.isAllowed('/ok')).toBe(true);
  });

  it('ends quiet hours on time in half-hour time zones', () => {
    const prefs = { quiet_start_hour: 22, quiet_end_hour: 7, timezone: 'Asia/Colombo' };
    expect(quietHoursRelease(new Date('2027-01-10T20:10:00Z'), prefs).toISOString()).toBe('2027-01-11T01:30:00.000Z');
  });

  it('treats IPv4-compatible IPv6 addresses as private', () => {
    expect(classifyAddress('::7f00:1')).not.toBe('public');
    expect(classifyAddress('::1')).toBe('private');
    expect(classifyAddress('2606:4700::1111')).toBe('public');
  });
});

it('treats blank settings as not set', async () => {
  const c = loadConfig({ AI_BASE_URL: '', AI_MODEL: '', SMTP_URL: '', DATABASE_URL: '', BROWSER_RENDERING: '', PORT: '' });
  expect(c).toMatchObject({ PORT: 4000, BROWSER_RENDERING: true });
  expect([c.AI_BASE_URL, c.AI_MODEL, c.SMTP_URL, c.DATABASE_URL]).toEqual([undefined, undefined, undefined, undefined]);
});

it.skipIf(!process.env.TEST_DATABASE_URL)('lets the API and the worker start together on an empty PostgreSQL database', async () => {
  for (let i = 0; i < 5; i++) {
    const db = await testDb();
    const others = await Promise.all(Array.from({ length: 4 }, () => createDb({ url: db.url })));
    const ran = await Promise.all(others.map((d) => migrate(d)));
    expect(ran.flat()).toHaveLength(new Set(ran.flat()).size);
    await Promise.all(others.map((d) => d.close()));
    await db.close();
  }
});

it.skipIf(!process.env.TEST_DATABASE_URL)('survives losing PostgreSQL connections, idle or in a transaction', async () => {
  const db = await testDb();
  const admin = await createDb({ url: process.env.TEST_DATABASE_URL });
  const pid = async (q: { query: Db['query'] }) => (await q.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]!.pid;
  const kill = async (p: number) => {
    await admin.query('SELECT pg_terminate_backend($1)', [p]);
    await new Promise((r) => setTimeout(r, 200)); // an unhandled error would surface here and fail the run
  };
  await kill(await pid(db));
  expect(await pid(db)).toBeGreaterThan(0);
  await expect(db.tx(async (q) => { await kill(await pid(q)); await q.query('SELECT 1'); })).rejects.toThrow();
  expect(await pid(db)).toBeGreaterThan(0);
  await admin.close();
  await db.close();
});

it('asks the AI about the five most important changes only, and keeps its own wording for the rest', async () => {
  let asked = 0;
  const ai = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const explain = JSON.parse(body).messages[0].content.startsWith('You explain');
      if (explain) asked++;
      const content = explain ? { summary: 'Written by the model.', inferences: [], suggestedAction: null } : { meaningChanged: true, confidence: 0.9 };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
    });
  });
  await new Promise<void>((r) => ai.listen(0, '127.0.0.1', r));
  const own = await createHarness({ BROWSER_RENDERING: 'false', AI_BASE_URL: `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`, AI_MODEL: 'stand-in' });
  const u = await signUp(own);
  const shop = (factors: number[]) => page(`<main><ul>${['Walnut desk', 'Oak shelf', 'Leather chair', 'Brass lamp', 'Wool carpet', 'Steel stool', 'Glass vase', 'Linen sofa'].map((name, i) => `<li>${name} $${Math.round(100 * (i + 1) * factors[i]!)}</li>`).join('')}</ul></main>`);
  site.html = shop(Array(8).fill(1));
  const id = (await u.call('post', '/monitors').send({ name: 'Shop', url: site.url, type: 'price' })).body.id as string;
  await runCycle(own);
  site.html = shop([0.97, 0.97, 0.97, 0.5, 0.5, 0.5, 0.5, 0.5]); // the big drops come last on the page
  await runCycle(own);
  const changes = (await u.call('get', `/monitors/${id}/changes`)).body.items as Array<Record<string, any>>;
  expect(changes).toHaveLength(8);
  expect(asked).toBe(5);
  const score = (byAi: boolean) => changes.filter((c) => (c.explanation.generator === 'ai') === byAi).map((c) => c.importanceScore as number);
  expect(score(true)).toHaveLength(5);
  expect(Math.min(...score(true))).toBeGreaterThan(Math.max(...score(false)));
  await own.close();
  await new Promise((r) => (ai.closeAllConnections(), ai.close(r)));
});

it('stops the scheduler only after the tick in progress, and does not start another', async () => {
  let started = 0;
  let finished = 0;
  const s = new Scheduler(h.db, 10, async () => {
    started++;
    await new Promise((r) => setTimeout(r, 150));
    finished++;
  });
  s.start();
  while (!started) await new Promise((r) => setTimeout(r, 5));
  await s.stop();
  expect([started, finished]).toEqual([1, 1]);
  await new Promise((r) => setTimeout(r, 200));
  expect(started).toBe(1);
});

it('gives up on a mail server that accepts the connection but never answers', { timeout: 20_000 }, async () => {
  const silent = net.createServer((socket) => void socket.on('error', () => undefined));
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const mail = createEmailSender(loadConfig({ EMAIL_TRANSPORT: 'smtp', SMTP_URL: `smtp://127.0.0.1:${(silent.address() as AddressInfo).port}` }));
  await expect(mail.send({ to: 'a@example.test', subject: 's', text: 't', html: 't' })).rejects.toThrow(/greeting/i);
  silent.close();
});

it('exports rules, collections, webhooks and summaries, without secrets', async () => {
  const u = await signUp(h);
  const id = await create(u, { keywords: ['deadline'] });
  const collection = (await u.call('post', '/collections').send({ name: 'Mine', color: '#6d5ae6' })).body.id as string;
  await u.call('post', `/collections/${collection}/monitors`).send({ monitorIds: [id] });
  await h.db.query(
    `INSERT INTO webhooks (id, user_id, name, url, format, secret) VALUES (gen_random_uuid(), $1, 'Team', 'https://hooks.slack.com/services/T0/B0/very-secret', 'slack', 'whsec_hidden')`,
    [u.userId],
  );
  const res = await u.call('get', '/settings/export');
  expect(res.status).toBe(200);
  expect(res.body.monitors[0]).toMatchObject({ keywords: ['deadline'], rendering: 'auto' });
  expect(res.body.collections[0].monitor_ids).toEqual([id]);
  expect(res.body.webhooks[0]).toMatchObject({ name: 'Team', url: 'hooks.slack.com' });
  expect(res.body.summaries).toEqual([]);
  expect(res.text).not.toMatch(/very-secret|whsec_/);
});

describe('what the privacy policy promises', () => {
  it('is readable without an account or JavaScript, and names the operator', async () => {
    const res = await request(h.app.getHttpServer()).get('/privacy');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).not.toMatch(/undefined|An AI service/);
    const { privacyPage } = await import('../src/http/privacy.js');
    const html = privacyPage(loadConfig({ OPERATOR_NAME: 'A & B <x>', CONTACT_EMAIL: 'me@example.test', AI_BASE_URL: 'https://ai.example.test/v1', AI_MODEL: 'm' }));
    expect(html).toContain('A &#38; B &#60;x&#62;');
    expect(html).toContain('mailto:me@example.test');
    expect(html).toContain('ai.example.test');
  });

  it('erases deleted monitors after 30 days, and old security records', async () => {
    const u = await signUp(h);
    const [kept, recent, old] = [await create(u), await create(u), await create(u)];
    await runCycle(h);
    const files = async (id: string) => (await h.db.query<{ storage_key: string }>(`SELECT storage_key FROM monitor_snapshots WHERE monitor_id = $1`, [id])).map((r) => r.storage_key);
    const [oldFile] = await files(old);
    expect(await h.blobs.get(oldFile!)).not.toBeNull();
    for (const id of [recent, old]) await u.call('delete', `/monitors/${id}`);
    await h.db.query(`UPDATE monitors SET deleted_at = now() - interval '31 days' WHERE id = $1`, [old]);
    await h.db.query(`UPDATE audit_logs SET created_at = now() - interval '366 days' WHERE user_id = $1 AND action = 'auth.register'`, [u.userId]);
    await h.pipeline.housekeeping.run();
    expect((await h.db.query<{ id: string }>(`SELECT id FROM monitors WHERE user_id = $1`, [u.userId])).map((r) => r.id).sort()).toEqual([kept, recent].sort());
    expect(await h.blobs.get(oldFile!)).toBeNull();
    expect(await h.blobs.get((await files(kept))[0]!)).not.toBeNull();
    const log = await h.db.query<{ action: string }>(`SELECT action FROM audit_logs WHERE user_id = $1`, [u.userId]);
    expect(log.map((r) => r.action)).not.toContain('auth.register');
    expect(log.map((r) => r.action)).toContain('monitor.delete');
  });

  it('keeps no IP address of a deleted account', async () => {
    const u = await signUp(h);
    await create(u);
    const ids = (await h.db.query<{ id: string }>(`SELECT id FROM audit_logs WHERE user_id = $1 AND ip IS NOT NULL`, [u.userId])).map((r) => r.id);
    expect(ids.length).toBeGreaterThan(0);
    expect((await u.call('post', '/settings/delete-account').send({ password: 'correct-horse-battery' })).status).toBe(200);
    expect(await h.db.query(`SELECT 1 FROM audit_logs WHERE (id = ANY($1::uuid[]) OR target_id = $2) AND (ip IS NOT NULL OR user_agent IS NOT NULL)`, [ids, u.userId])).toEqual([]);
  });
});
