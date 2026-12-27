import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrowserRenderer, needsRendering } from '../src/pipeline/acquisition/browser.js';
import { matchesKeywords } from '../src/pipeline/check-processor.js';
import { localParts } from '../src/pipeline/digests.js';
import { createHarness, ORIGIN, page, runCycle, signUp, Site, type Harness } from './helpers.js';

const sent: Array<{ to: string; subject: string; text: string; html: string }> = [];
let h: Harness;
let site: Site;
let hook: { url: string; status: number; received: Array<{ headers: http.IncomingHttpHeaders; body: string }>; server: http.Server };

beforeAll(async () => {
  h = await createHarness({ FETCH_TIMEOUT_MS: '5000' }, { enabled: true, send: async (m) => void sent.push(m as (typeof sent)[number]) });
});
afterAll(() => h.close());
beforeEach(async () => {
  sent.length = 0;
  site = await new Site().start();
  hook = { url: '', status: 200, received: [], server: null as never };
  hook.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      hook.received.push({ headers: req.headers, body });
      res.writeHead(hook.status).end('ok');
    });
  });
  await new Promise<void>((r) => hook.server.listen(0, '127.0.0.1', r));
  hook.url = `http://127.0.0.1:${(hook.server.address() as AddressInfo).port}/hook`;
});
afterEach(async () => {
  await site.stop();
  hook.server.closeAllConnections();
  await new Promise((r) => hook.server.close(r));
});

type User = Awaited<ReturnType<typeof signUp>>;
const http_ = () => request(h.app.getHttpServer());
const publicPost = (path: string, body: object) => http_().post(`/api/v1${path}`).set('Origin', ORIGIN).send(body);
const tokenFrom = (text: string) => /#token=([\w-]+)/.exec(text)![1]!;
const deadline = (d: string) => page(`<main><h1>Admissions</h1><p>Applications close on ${d}.</p></main>`);
async function watch(u: User, extra: object = {}) {
  const res = await u.call('post', '/monitors').send({ name: 'Watch', url: site.url, ...extra });
  expect(res.status).toBe(201);
  return res.body.id as string;
}
const changesOf = async (u: User) => (await u.call('get', '/changes')).body.items as Array<Record<string, unknown>>;

describe('account', () => {
  it('confirms an email address with a single-use link', async () => {
    const u = await signUp(h);
    expect((await u.call('get', '/auth/me')).body.user.emailVerified).toBe(false);
    await h.pipeline.emailWorker.drain();
    const mail = sent.find((m) => m.to === u.email)!;
    const token = tokenFrom(mail.text);
    expect(await h.db.query(`SELECT 1 FROM auth_tokens WHERE token_hash = $1`, [token])).toHaveLength(0); // only the hash is stored
    expect((await publicPost('/auth/verify-email', { token })).status).toBe(200);
    expect((await u.call('get', '/auth/me')).body.user.emailVerified).toBe(true);
    expect((await publicPost('/auth/verify-email', { token })).body.error.code).toBe('LINK_EXPIRED');
  });

  it('resets a password, signs out every session and never reveals unknown addresses', async () => {
    const u = await signUp(h);
    expect((await publicPost('/auth/forgot-password', { email: 'nobody@example.test' })).body).toEqual({ ok: true });
    expect((await publicPost('/auth/forgot-password', { email: u.email })).body).toEqual({ ok: true });
    await h.pipeline.emailWorker.drain();
    const mail = sent.find((m) => m.to === u.email && /Reset/.test(m.subject))!;
    expect(sent.some((m) => m.to === 'nobody@example.test')).toBe(false);
    const token = tokenFrom(mail.text);
    expect((await publicPost('/auth/verify-email', { token })).status).toBe(410); // wrong kind
    expect((await publicPost('/auth/reset-password', { token, password: 'a-brand-new-password' })).status).toBe(200);
    expect((await u.call('get', '/auth/me')).status).toBe(401);
    expect((await publicPost('/auth/login', { email: u.email, password: 'a-brand-new-password' })).status).toBe(200);
    expect((await publicPost('/auth/reset-password', { token, password: 'another-password-1' })).status).toBe(410);
  });

  it('rejects expired links', async () => {
    const u = await signUp(h);
    await h.pipeline.emailWorker.drain();
    await h.db.query(`UPDATE auth_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [u.userId]);
    expect((await publicPost('/auth/verify-email', { token: tokenFrom(sent.find((m) => m.to === u.email)!.text) })).status).toBe(410);
  });

  it('changes name and password and manages sessions', async () => {
    const u = await signUp(h);
    const other = await signUp(h);
    expect((await u.call('patch', '/auth/me').send({ displayName: 'New Name' })).body.user.displayName).toBe('New Name');
    expect((await u.call('post', '/auth/change-password').send({ currentPassword: 'wrong', newPassword: 'a-brand-new-password' })).status).toBe(403);
    await publicPost('/auth/login', { email: u.email, password: 'correct-horse-battery' });
    const sessions = (await u.call('get', '/auth/sessions')).body as Array<{ id: string; current: boolean }>;
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    expect((await other.call('delete', `/auth/sessions/${sessions[0]!.id}`)).status).toBe(404);
    expect((await u.call('post', '/auth/change-password').send({ currentPassword: 'correct-horse-battery', newPassword: 'a-brand-new-password' })).status).toBe(200);
    expect((await u.call('get', '/auth/sessions')).body).toHaveLength(1);
  });

  it('does not email alerts to an unconfirmed address', async () => {
    const u = await signUp(h);
    await u.call('patch', '/notifications/preferences').send({ email: true });
    site.html = deadline('January 20');
    await watch(u);
    await runCycle(h);
    site.html = deadline('January 11');
    await runCycle(h);
    const d = (await u.call('get', '/notifications')).body.items[0].deliveries.find((x: { channel: string }) => x.channel === 'email');
    expect(d.status).toBe('skipped');
    expect(sent.filter((m) => m.to === u.email && !/Confirm/.test(m.subject))).toHaveLength(0);
  });
});

describe('webhooks', () => {
  it('signs and delivers a detected change', async () => {
    const u = await signUp(h);
    const { id, secret } = (await u.call('post', '/webhooks').send({ name: 'Mine', url: hook.url })).body;
    site.html = deadline('January 20');
    await watch(u);
    await runCycle(h);
    site.html = deadline('January 11');
    await runCycle(h);
    expect(hook.received).toHaveLength(1);
    const { headers, body } = hook.received[0]!;
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(String(headers['x-pulse-signature']))!;
    expect(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')).toBe(v1);
    expect(JSON.parse(body)).toMatchObject({ event: 'change.detected', monitor: { name: 'Watch' }, change: { importance: expect.any(String) } });
    const [w] = (await u.call('get', '/webhooks')).body;
    expect(w).toMatchObject({ id, lastDelivery: { status: 'sent', httpStatus: 200, attempts: 1 } });
    expect(JSON.stringify(w)).not.toContain(secret);
  });

  it('retries failures, then records them', async () => {
    const u = await signUp(h);
    const { id } = (await u.call('post', '/webhooks').send({ name: 'Broken', url: hook.url })).body;
    hook.status = 500;
    await u.call('post', `/webhooks/${id}/test`);
    await h.pipeline.webhookWorker.drain();
    expect((await u.call('get', `/webhooks/${id}/deliveries`)).body[0]).toMatchObject({ event: 'test', status: 'failed', httpStatus: 500, error: 'The receiver answered HTTP 500.' });
    site.html = deadline('January 20');
    await watch(u);
    await runCycle(h);
    site.html = deadline('January 11');
    await runCycle(h);
    expect((await u.call('get', `/webhooks/${id}/deliveries`)).body[0]).toMatchObject({ event: 'change.detected', status: 'pending', attempts: 1 });
    hook.status = 200;
    await h.db.query(`UPDATE jobs SET run_at = now() WHERE queue = 'webhook' AND status = 'queued'`);
    await h.pipeline.webhookWorker.drain();
    expect((await u.call('get', `/webhooks/${id}/deliveries`)).body[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('respects the minimum level, ownership and address rules', async () => {
    const u = await signUp(h);
    const other = await signUp(h);
    const { id } = (await u.call('post', '/webhooks').send({ name: 'Critical only', url: hook.url, minLevel: 'critical' })).body;
    expect((await other.call('post', `/webhooks/${id}/test`)).status).toBe(404);
    expect((await other.call('delete', `/webhooks/${id}`)).status).toBe(404);
    expect((await u.call('post', '/webhooks').send({ name: 'x', url: hook.url, format: 'slack' })).status).toBe(422);
    site.html = page('<main><p>The library opens at nine in the morning.</p></main>');
    await watch(u);
    await runCycle(h);
    site.html = page('<main><p>The library opens at ten in the morning.</p></main>');
    await runCycle(h);
    expect(hook.received).toHaveLength(0);
    const strict = await createHarness({ ALLOW_PRIVATE_NETWORK_TARGETS: 'false' });
    const s = await signUp(strict);
    expect((await s.call('post', '/webhooks').send({ name: 'x', url: 'http://169.254.169.254/latest' })).status).toBe(422);
    await strict.close();
  });
});

describe('summaries and insights', () => {
  it('reads the local hour, date and weekday', () => {
    expect(localParts(new Date('2026-01-05T23:30:00Z'), 'Asia/Colombo')).toEqual({ date: '2026-01-06', hour: 5, weekday: 2 });
    expect(localParts(new Date('2026-01-05T00:10:00Z'), 'UTC')).toEqual({ date: '2026-01-05', hour: 0, weekday: 1 });
  });

  it('creates one scheduled summary per period and emails it', async () => {
    const u = await signUp(h);
    await h.db.query(`UPDATE users SET email_verified_at = now() WHERE id = $1`, [u.userId]);
    site.html = deadline('January 20');
    await watch(u);
    await runCycle(h);
    site.html = deadline('January 11');
    await runCycle(h);
    await u.call('patch', '/notifications/preferences').send({ digest: 'daily', digestHour: 0, timezone: 'UTC' });
    const now = new Date(Date.now() + 1000);
    expect(await h.pipeline.digests.tick(now)).toBe(1);
    expect(await h.pipeline.digests.tick(now)).toBe(0);
    await h.pipeline.emailWorker.drain();
    const mails = sent.filter((m) => m.to === u.email && /summary/.test(m.subject));
    expect(mails).toHaveLength(1);
    const [d] = (await u.call('get', '/insights/digests')).body;
    expect(d).toMatchObject({ scheduled: true, emailStatus: 'sent', content: { totals: { changes: 1 }, ai: null } });
    expect(d.content.items[0].summary).toMatch(/9 days/);
    expect(mails[0]!.text).toContain(d.content.items[0].changeId);
  });

  it('reports real totals, only for the owner', async () => {
    const u = await signUp(h);
    const other = await signUp(h);
    site.html = deadline('January 20');
    await watch(u);
    await runCycle(h);
    site.html = deadline('January 11');
    await runCycle(h);
    const i = (await u.call('get', '/insights?days=30')).body;
    expect(i).toMatchObject({ reliability: { checks: 2, succeeded: 2 }, busiest: [{ name: 'Watch', changes: 1 }], ai: { configured: false }, suggestions: [] });
    expect((await other.call('get', '/insights')).body).toMatchObject({ categories: [], reliability: { checks: 0 } });
    expect((await u.call('post', '/insights/digests').send({ days: 7 })).body.id).toBeTruthy();
    expect((await other.call('get', '/insights/digests')).body).toEqual([]);
  });

  it('suggests lower sensitivity after repeated dismissals', async () => {
    const u = await signUp(h);
    site.html = deadline('January 20');
    const id = await watch(u);
    await runCycle(h);
    for (const d of ['January 19', 'January 18', 'January 17']) {
      site.html = deadline(d);
      await runCycle(h);
    }
    await h.db.query(`UPDATE detected_changes SET status = 'not_important' WHERE monitor_id = $1`, [id]);
    const [s] = (await u.call('get', '/insights')).body.suggestions;
    expect(s).toMatchObject({ monitorId: id, action: 'Lower sensitivity', patch: { sensitivity: 'low' } });
    expect((await u.call('patch', `/monitors/${id}`).send(s.patch)).status).toBe(200);
    expect((await u.call('get', '/insights')).body.suggestions).toEqual([]);
  });
});

describe('keyword rules', () => {
  it('matches either version, case-insensitively', () => {
    const c = { before: 'Old Price', after: 'new text', details: {} } as never;
    expect(matchesKeywords(c, [], [])).toBe(true);
    expect(matchesKeywords(c, ['price'], [])).toBe(true);
    expect(matchesKeywords(c, ['stock'], [])).toBe(false);
    expect(matchesKeywords(c, ['price'], ['NEW'])).toBe(false);
  });

  it('reports only changes that mention a keyword, and shows recent checks', async () => {
    const u = await signUp(h);
    const body = (d: string, t: string) => page(`<main><p>Applications close on ${d}.</p><p>The library is ${t} on Sundays.</p></main>`);
    site.html = body('January 20', 'open');
    const id = await watch(u, { keywords: ['applications'] });
    await runCycle(h);
    site.html = body('January 20', 'closed');
    await runCycle(h);
    expect(await changesOf(u)).toHaveLength(0);
    site.html = body('January 11', 'closed');
    await runCycle(h);
    expect(await changesOf(u)).toHaveLength(1);
    const m = (await u.call('patch', `/monitors/${id}`).send({ keywords: [], ignoreKeywords: ['library'], rendering: 'never' })).body;
    expect(m).toMatchObject({ keywords: [], ignoreKeywords: ['library'], rendering: 'never' });
    expect(m.recentChecks.map((c: { status: string }) => c.status)).toEqual(['baseline', expect.any(String), 'changed']);
  });
});

describe('browser rendering', () => {
  const shell = (script: string) => page(`<div id="root"></div><script>${script}</script>`);

  it('recognizes empty shells only', () => {
    expect(needsRendering(shell('x()'))).toBe(true);
    expect(needsRendering(page('<main><p>Short static page</p></main>'))).toBe(false);
    expect(needsRendering(page(`<p>${'Plenty of text. '.repeat(30)}</p><script>x()</script>`))).toBe(false);
  });

  it('monitors content that only exists after JavaScript runs', { timeout: 60_000 }, async () => {
    const u = await signUp(h);
    const app = (d: string) => shell(`document.getElementById('root').innerHTML = '<main><p>Applications close on ' + '${d}' + '.</p></main>'`);
    site.html = app('January 20');
    const id = await watch(u);
    await runCycle(h);
    expect((await u.call('get', `/monitors/${id}`)).body).toMatchObject({ rendering: 'always', lastError: null });
    site.html = app('January 11');
    await runCycle(h);
    const items = await changesOf(u);
    expect(items).toHaveLength(1);
    expect((items[0]!.explanation as { summary: string }).summary).toMatch(/9 days/);
  });

  it('gives page scripts no way to reach private addresses', { timeout: 60_000 }, async () => {
    const renderer = new BrowserRenderer({ timeoutMs: 5000, maxBytes: 1e6, maxRedirects: 3, userAgent: 'test', allowPrivateNetwork: false, sandbox: process.env.BROWSER_SANDBOX !== 'false' });
    const u = hook.url;
    const script = `
      const out = document.getElementById('root');
      new Image().src = '${u}?img';
      document.body.append(Object.assign(document.createElement('iframe'), { src: '${u}?frame' }));
      try { new WebSocket('${u.replace('http', 'ws')}'); } catch {}
      try { navigator.sendBeacon('${u}', 'x'); } catch {}
      window.open('${u}?popup');
      fetch('${u}', { mode: 'no-cors' }).then(() => out.textContent = 'REACHED', () => out.textContent = 'blocked');`;
    const html = await renderer.render('http://example.com/', { status: 200, contentType: 'text/html', body: Buffer.from(shell(script)) });
    await renderer.close();
    expect(html).toContain('>blocked<');
    expect(hook.received).toHaveLength(0);
  });
});
