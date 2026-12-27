import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, page, runCycle, signUp, Site, type Harness } from './helpers.js';
import { Worker } from '../src/pipeline/queue.js';

let h: Harness;
let site: Site;
const sent: Array<{ to: string; subject: string }> = [];
let emailFails = 0;

beforeAll(async () => {
  h = await createHarness({ FETCH_TIMEOUT_MS: '1000' }, {
    enabled: true,
    send: async (m) => {
      if (emailFails > 0) {
        emailFails--;
        throw new Error('smtp unavailable');
      }
      sent.push(m);
    },
  });
});
afterAll(() => h.close());
beforeEach(async () => { site = await new Site().start(); });
afterEach(async () => {
  await h.db.query(`UPDATE monitors SET status = 'disabled'`);
  await site.stop();
});

const deadlinePage = (s: string) => page(`<main><h2>Key dates</h2><p class="deadline">${s}</p><p>Ad: ${Math.random() > 2 ? '' : 'none'}</p></main>`);
const target = { selector: 'p.deadline', tag: 'p', stableClasses: ['deadline'], textSample: 'Applications close on January 20.', headingContext: 'Key dates' };

async function createMonitor(u: Awaited<ReturnType<typeof signUp>>, extra: object = {}) {
  const res = await u.call('post', '/monitors').send({ name: 'Admissions', url: site.url, type: 'deadline', mode: 'element', fingerprint: target, importance: 'high', ...extra });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe('vertical slice', () => {
  it('monitor → schedule → extract → compare → change → dashboard → notification', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    const id = await createMonitor(u);

    expect(await h.pipeline.scheduler.tick()).toBe(1);
    await h.pipeline.checkWorker.drain();
    let m = (await u.call('get', `/monitors/${id}`)).body;
    expect(m).toMatchObject({ status: 'active', currentValue: 'Applications close on January 20.', changeCount: 0 });

    site.html = deadlinePage('Final application deadline: January 15.');
    await runCycle(h);

    m = (await u.call('get', `/monitors/${id}`)).body;
    expect(m).toMatchObject({ status: 'changed', currentValue: 'Final application deadline: January 15.', changeCount: 1 });

    const changes = (await u.call('get', '/changes')).body;
    expect(changes.total).toBe(1);
    expect(changes.items[0]).toMatchObject({ category: 'deadline_change', details: { direction: 'earlier', deltaDays: -5 } });
    expect(changes.items[0].explanation.summary).toContain('earlier by 5 days');

    const detail = (await u.call('get', `/changes/${changes.items[0].id}`)).body;
    expect(detail.previousText).toBe('Applications close on January 20.');
    expect(detail.textDiff.some((s: { op: string }) => s.op === 'insert')).toBe(true);

    const notes = (await u.call('get', '/notifications')).body;
    expect(notes.unread).toBe(1);
    expect(notes.items[0].deliveries).toEqual(expect.arrayContaining([expect.objectContaining({ channel: 'browser', status: 'pending' })]));

    const overview = (await u.call('get', '/overview')).body;
    expect(overview).toMatchObject({ activeMonitors: 1, checks: { total: 2, succeeded: 2, failed: 0 }, changes: { total: 1 } });
    expect(overview.changesPerDay).toHaveLength(14);

    const fb = await u.call('post', `/changes/${detail.id}/feedback`).send({ verdict: 'resolved' });
    expect(fb.body.status).toBe('resolved');
    expect((await u.call('get', `/monitors/${id}`)).body.status).toBe('active');
  });

  it('filters changes, alerts and activity, and counts each review state', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    const id = await createMonitor(u);
    await runCycle(h);
    site.html = deadlinePage('Applications close on January 15.');
    await runCycle(h);
    const get = async (q: string) => (await u.call('get', q)).body;
    const total = async (q: string) => (await get(`/changes?${q}`)).total;
    expect(await get('/changes?status=resolved')).toMatchObject({ total: 0, items: [], counts: { new: 1 } });
    expect([await total('q=JANUARY 15'), await total('q=admissions'), await total('q=nothing like it'), await total('q=%25')]).toEqual([1, 1, 0, 0]);
    expect([await total(`monitorId=${id}`), await total('category=price_change'), await total('level=critical&status=resolved')]).toEqual([1, 0, 0]);
    expect(await total('days=7')).toBe(1);
    await h.db.query(`UPDATE detected_changes SET detected_at = now() - interval '8 days' WHERE monitor_id = $1`, [id]);
    expect([await total('days=7'), await total('days=30')]).toEqual([0, 1]);
    expect((await get('/notifications?level=low')).items).toHaveLength(1);
    await h.db.query(`UPDATE notifications SET importance_level = 'low' WHERE monitor_id = $1`, [id]);
    expect((await get('/notifications?level=high')).items).toHaveLength(0);
    expect((await get('/activity?q=no such thing')).items).toHaveLength(0);
    expect((await get('/activity?q=admissions')).items.length).toBeGreaterThan(0);
  });

  it('9. never creates duplicate changes or notifications', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    const id = await createMonitor(u);
    await runCycle(h);
    const baseline = (await h.db.query<{ current_snapshot_id: string }>('SELECT current_snapshot_id FROM monitors WHERE id = $1', [id]))[0]!.current_snapshot_id;
    site.html = deadlinePage('Applications close on January 15.');
    await runCycle(h);
    await runCycle(h);
    // Simulate a job replayed after a crash that happened before the monitor pointer moved.
    await h.db.query('UPDATE monitors SET current_snapshot_id = $2 WHERE id = $1', [id, baseline]);
    await runCycle(h);
    expect((await u.call('get', '/changes')).body.total).toBe(1);
    expect((await u.call('get', '/notifications')).body.items).toHaveLength(1);
  });

  it('reports a value that flips back and forth every time, and stores no snapshot when nothing changed', async () => {
    const u = await signUp(h);
    const price = (p: string) => page(`<main><h1>X200</h1><p class="price">${p}</p></main>`);
    site.html = price('$249.00');
    const id = (await u.call('post', '/monitors').send({ name: 'X200', url: site.url, type: 'price' })).body.id;
    await runCycle(h);
    for (const p of ['$199.00', '$249.00', '$199.00']) {
      site.html = price(p);
      await runCycle(h);
      await runCycle(h);
    }
    expect((await u.call('get', '/changes')).body.total).toBe(3);
    expect((await u.call('get', '/notifications')).body.items).toHaveLength(3);
    const history = (await u.call('get', `/monitors/${id}/history`)).body;
    expect(history.map((p: { value: number }) => p.value)).toEqual([249, 199, 249, 199, 199]);
    expect(await h.db.query('SELECT 1 FROM monitor_snapshots WHERE monitor_id = $1', [id])).toHaveLength(4);
    expect((await u.call('get', `/monitors/${id}/checks`)).body).toHaveLength(7);
  });

  it('does not lose an alert when the worker fails between saving a change and notifying', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    await createMonitor(u);
    await runCycle(h);
    site.html = deadlinePage('Applications close on January 14.');
    const original = h.pipeline.notifier.notifyChanges;
    h.pipeline.notifier.notifyChanges = () => Promise.reject(new Error('database went away'));
    await runCycle(h);
    h.pipeline.notifier.notifyChanges = original;
    expect((await u.call('get', '/notifications')).body.items).toHaveLength(0);
    await h.db.query(`UPDATE jobs SET run_at = now() WHERE status = 'queued'`);
    await h.pipeline.checkWorker.drain();
    expect((await u.call('get', '/changes')).body.total).toBe(1);
    expect((await u.call('get', '/notifications')).body.items).toHaveLength(1);
  });

  it('extension pulls pending browser notifications exactly once', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    await createMonitor(u);
    await runCycle(h);
    site.html = deadlinePage('Applications close on January 12.');
    await runCycle(h);
    const key = (await u.call('post', '/api-keys').send({ name: 'ext' })).body.key;
    const request = (await import('supertest')).default;
    const bearer = { Authorization: `Bearer ${key}` };
    const pending = await request(h.app.getHttpServer()).get('/api/v1/extension/notifications/pending').set(bearer);
    expect(pending.body.items).toHaveLength(1);
    const ack = await request(h.app.getHttpServer()).post('/api/v1/extension/notifications/ack').set(bearer).send({ deliveryIds: [pending.body.items[0].deliveryId] });
    expect(ack.body.acknowledged).toBe(1);
    expect((await request(h.app.getHttpServer()).get('/api/v1/extension/notifications/pending').set(bearer)).body.items).toHaveLength(0);
  });

  it('emails are retried and tracked', async () => {
    const u = await signUp(h);
    await u.call('patch', '/notifications/preferences').send({ email: true });
    await h.db.query(`UPDATE users SET email_verified_at = now() WHERE id = $1`, [u.userId]);
    site.html = deadlinePage('Applications close on January 20.');
    await createMonitor(u);
    await runCycle(h);
    emailFails = 1;
    site.html = deadlinePage('Applications close on January 11.');
    await runCycle(h);
    expect(sent.filter((m) => m.to === u.email)).toHaveLength(0);
    await h.db.query(`UPDATE jobs SET run_at = now() WHERE queue = 'email' AND status = 'queued'`);
    await h.pipeline.emailWorker.drain();
    expect(sent.filter((m) => m.to === u.email)).toHaveLength(1);
    const d = (await u.call('get', '/notifications')).body.items[0].deliveries.find((x: { channel: string }) => x.channel === 'email');
    expect(d).toMatchObject({ status: 'sent', attempts: 2 });
  });
});

describe('failure handling', () => {
  const lastRun = async (id: string) => (await h.db.query<Record<string, unknown>>('SELECT * FROM monitor_check_runs WHERE monitor_id = $1 ORDER BY started_at DESC LIMIT 1', [id]))[0]!;
  const retryNow = async () => {
    await h.db.query(`UPDATE jobs SET run_at = now() WHERE status = 'queued'`);
    await h.pipeline.checkWorker.drain();
  };

  it('7. handles a website timeout: retries with backoff, then reports an error', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    site.delayMs = 2500;
    const id = await createMonitor(u);
    await h.pipeline.scheduler.tick();
    await h.pipeline.checkWorker.drain();
    expect(await lastRun(id)).toMatchObject({ status: 'failed', error_code: 'TIMEOUT' });
    const job = (await h.db.query<Record<string, unknown>>(`SELECT * FROM jobs WHERE payload->>'monitorId' = $1`, [id]))[0]!;
    expect(job).toMatchObject({ status: 'queued', attempts: 1 });
    expect(new Date(job.run_at as string).getTime()).toBeGreaterThan(Date.now() + 10_000);
    await retryNow();
    await retryNow();
    const m = (await u.call('get', `/monitors/${id}`)).body;
    expect(m.status).toBe('error');
    expect(m.lastError).toMatch(/too long/);
    // …and recovers by itself once the site is back.
    site.delayMs = 0;
    await runCycle(h);
    expect((await u.call('get', `/monitors/${id}`)).body).toMatchObject({ status: 'active', lastError: null });
  });

  it('8. recovers a job whose worker died', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    const id = await createMonitor(u);
    await h.pipeline.scheduler.tick();
    // A worker claims the job and disappears.
    await h.db.query(`UPDATE jobs SET status = 'running', attempts = 1, locked_by = 'dead', lease_expires_at = now() + interval '1 minute' WHERE payload->>'monitorId' = $1`, [id]);
    const other = new Worker(h.db, 'check', h.pipeline.processor.handle, { concurrency: 2, pollMs: 100, leaseSeconds: 30, timeoutMs: 10_000 });
    await other.drain();
    expect((await u.call('get', `/monitors/${id}`)).body.lastCheckedAt).toBeNull(); // lease still valid
    await h.db.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE locked_by = 'dead'`);
    await other.drain();
    expect((await u.call('get', `/monitors/${id}`)).body.currentValue).toContain('January 20');
  });

  it('10. invalid content, missing element, auth walls and robots.txt are reported, never faked as changes', async () => {
    const u = await signUp(h);
    site.html = deadlinePage('Applications close on January 20.');
    const id = await createMonitor(u);
    await runCycle(h);
    site.html = '<<<not really html';
    await runCycle(h);
    expect(await lastRun(id)).toMatchObject({ status: 'failed', error_code: 'TARGET_NOT_FOUND' });
    site.headers = { 'content-type': 'application/pdf' };
    await runCycle(h);
    expect(await lastRun(id)).toMatchObject({ error_code: 'UNSUPPORTED_CONTENT' });
    site.headers = {};
    site.status = 403;
    await runCycle(h);
    expect((await u.call('get', `/monitors/${id}`)).body.status).toBe('auth_required');
    expect((await u.call('get', '/changes')).body.total).toBe(0);

    const blocked = await new Site().start();
    blocked.robots = 'User-agent: *\nDisallow: /page';
    const r = await u.call('post', '/monitors').send({ name: 'Robots', url: blocked.url });
    await runCycle(h);
    expect(await lastRun(r.body.id)).toMatchObject({ error_code: 'ROBOTS_DISALLOWED' });
    expect(blocked.hits).toBe(0);
    await blocked.stop();
  });

  it('reports a page that is nested too deeply instead of crashing the worker', async () => {
    const u = await signUp(h);
    site.html = '<div>'.repeat(50_000);
    const id = (await u.call('post', '/monitors').send({ name: 'Deep', url: site.url, type: 'general' })).body.id;
    await runCycle(h);
    expect(await lastRun(id)).toMatchObject({ status: 'failed', error_code: 'UNSUPPORTED_CONTENT' });
  });

  it('reports only the edited line of a very long page', async () => {
    const u = await signUp(h);
    const long = (edit: string) => page(`<main>${Array.from({ length: 3000 }, (_, i) => `<p>${i === 10 ? edit : `Line number ${i} of the handbook`}</p>`).join('')}</main>`);
    site.html = long('Visitors must sign in at reception');
    await u.call('post', '/monitors').send({ name: 'Handbook', url: site.url, type: 'general' });
    await runCycle(h);
    site.html = long('Visitors must sign in at the north gate');
    await runCycle(h);
    const changes = (await u.call('get', '/changes')).body;
    expect(changes.total).toBe(1);
    expect(changes.items[0].after).toBe('Visitors must sign in at the north gate');
  });

  it('edits every setting of a monitor', async () => {
    const u = await signUp(h);
    const id = await createMonitor(u);
    const change = { name: 'Renamed', type: 'general', intervalMinutes: 30, sensitivity: 'high', importance: 'low', notifyMinLevel: 'high', instructions: 'Only dates' };
    const r = await u.call('patch', `/monitors/${id}`).send(change);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject(change);
    expect((await u.call('patch', `/monitors/${id}`).send({ intervalMinutes: 1 })).status).toBe(422);
  });

  it('pausing cancels queued checks', async () => {
    const u = await signUp(h);
    const id = await createMonitor(u);
    await h.pipeline.scheduler.tick();
    await u.call('patch', `/monitors/${id}`).send({ status: 'paused' });
    await h.pipeline.checkWorker.drain();
    expect(site.hits).toBe(0);
    expect((await h.db.query<{ status: string }>(`SELECT status FROM jobs WHERE payload->>'monitorId' = $1`, [id]))[0]!.status).toBe('cancelled');
  });
});
