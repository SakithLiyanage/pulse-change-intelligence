/**
 * The product's critical path in a real browser with the real extension, API, workers and database:
 * pick an element → monitor → scheduled check → change → dashboard → browser notification.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startFixtureSite } from '../fixture-site/server.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const SHOTS = join(import.meta.dirname, 'test-results');
const PORT = 4117;
const APP = `http://localhost:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'pulse-e2e-'));
let api, site, ctx, page, sw, extId, log = '';
const problems = [];

const until = async (what, fn, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}\n${log.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};
const get = (path) => page.evaluate((p) => fetch(`/api/v1${p}`).then((r) => r.json()), path);
const shot = (p, name) => p.screenshot({ path: join(SHOTS, `${name}.png`) });

before(async () => {
  mkdirSync(SHOTS, { recursive: true });
  site = await startFixtureSite(4618);
  api = spawn(process.execPath, ['--liftoff-only', 'dist/main.js'], {
    cwd: join(ROOT, 'apps/api'),
    env: { ...process.env, NODE_ENV: 'development', PORT: String(PORT), PULSE_ROLE: 'all', DATABASE_URL: '', PULSE_DATA_DIR: join(tmp, 'data'), WEB_ORIGIN: APP, WEB_DIST_DIR: join(ROOT, 'apps/web/dist'), ALLOW_PRIVATE_NETWORK_TARGETS: 'true', EMAIL_TRANSPORT: 'log', SCHEDULER_INTERVAL_MS: '500', WORKER_POLL_MS: '200', FETCH_PER_HOST_DELAY_MS: '0' },
  });
  api.stdout.on('data', (d) => (log += d));
  api.stderr.on('data', (d) => (log += d));
  await until('the API', () => fetch(`${APP}/api/v1/health`).then((r) => r.ok), 60_000);
  const ext = join(ROOT, 'apps/extension/dist');
  ctx = await chromium.launchPersistentContext(join(tmp, 'profile'), { channel: 'chromium', headless: true, viewport: { width: 1280, height: 860 }, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  extId = new URL(sw.url()).host;
  page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/401/.test(m.text()) && problems.push(m.text()));
});

after(async () => {
  await ctx?.close();
  if (api && api.exitCode === null) {
    api.kill();
    await new Promise((r) => api.once('exit', r));
  }
  await site?.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('from picking an element to a browser notification', { timeout: 180_000 }, async (t) => {
  let key, monitor;

  await t.test('sign up and get a connection key during onboarding', async () => {
    await page.goto(APP);
    await page.getByText(/moved earlier by 5 days/).first().waitFor(); // the live demo runs the real engine
    await page.getByRole('button', { name: 'Just noise' }).click();
    await page.getByText('Nothing worth telling you about.').waitFor();
    await page.getByRole('button', { name: 'Deadline' }).click();
    await page.locator('.demo-out .hit strong').first().waitFor();
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(SHOTS, '01-landing.png'), fullPage: true });
    await page.getByRole('link', { name: 'Start monitoring' }).first().click();
    await page.getByLabel('Name').waitFor();
    await shot(page, '01-register');
    await page.getByLabel('Name').fill('Asha');
    await page.getByLabel('Email').fill('asha@example.test');
    await page.getByLabel('Password').fill('correct-horse-battery');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByRole('button', { name: 'Create connection key' }).click();
    key = await page.locator('.banner code').textContent();
    assert.match(key, /^pulse_/);
    await page.getByRole('button', { name: 'Skip setup' }).click();
    await page.getByText('Pick something to watch').waitFor();
  });

  await t.test('connect the extension', async () => {
    const popup = await ctx.newPage();
    await popup.setViewportSize({ width: 360, height: 560 });
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await popup.getByLabel('Server address').fill(APP);
    await popup.getByLabel('Connection key').fill('pulse_wrong_key_wrong_key_wrong');
    await popup.getByRole('button', { name: 'Connect' }).click();
    await popup.getByText('invalid or revoked').waitFor();
    await popup.getByLabel('Connection key').fill(key);
    await popup.getByRole('button', { name: 'Connect' }).click();
    await popup.getByText('asha@example.test').waitFor();
    await popup.close();
  });

  await t.test('pick an element on a page and create a monitor by keyboard', async () => {
    const p = await ctx.newPage();
    await p.goto(`${site.url}/admissions`);
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    const r = await popup.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url?.startsWith(url));
      return chrome.runtime.sendMessage({ type: 'start', tabId: tab.id, mode: 'element' });
    }, site.url);
    assert.deepEqual(r, { ok: true });
    await popup.close();
    await p.bringToFront();
    const target = p.locator('.deadline');
    await target.hover();
    await shot(p, '02-picker');
    await target.click();
    await shot(p, '03-panel');
    await p.keyboard.type('Grad admissions');
    await p.keyboard.press('Enter');
    monitor = await until('the monitor', async () => (await get('/monitors')).items[0]).catch(async (e) => {
      await shot(p, 'debug-create');
      throw e;
    });
    await p.waitForTimeout(300);
    await shot(p, '04-created');
    assert.equal(monitor.name, 'Grad admissions');
    assert.equal(monitor.type, 'deadline');
    assert.equal(monitor.mode, 'element');
    await p.close();
  });

  const settle = async (n) => until(`check ${n}`, async () => (await get(`/monitors/${monitor.id}/checks`)).filter((c) => c.status !== 'running').length >= n);

  await t.test('the scheduler captures a baseline; page noise is not a change', async () => {
    await settle(1);
    const m = await get(`/monitors/${monitor.id}`);
    assert.equal(m.currentValue, 'Applications close on January 20.');
    await page.goto(`${APP}/app/monitors/${monitor.id}`);
    await page.getByRole('button', { name: 'Check now' }).click();
    await settle(2);
    assert.equal((await get('/changes')).total, 0);
  });

  await t.test('a reworded, earlier deadline becomes one change with an explanation', async () => {
    site.state.deadline = 'Final application deadline: January 15.';
    // Manual checks are limited to one per minute, so wait for the next slot like a user would.
    await until('the check to be queued', async () => {
      const r = await page.evaluate((id) => fetch(`/api/v1/monitors/${id}/check`, { method: 'POST' }).then((x) => x.json()), monitor.id);
      if (!r.queued) await new Promise((x) => setTimeout(x, 2000));
      return r.queued;
    }, 80_000);
    const change = await until('the change', async () => (await get('/changes')).items[0]);
    assert.equal(change.category, 'deadline_change');
    assert.equal(change.details.deltaDays, -5);
    await page.goto(`${APP}/app`);
    await page.locator('.change.unseen a', { hasText: 'moved earlier by 5 days' }).click();
    await page.getByText('Possible meaning').waitFor();
    await shot(page, '05-change');
    await page.getByRole('button', { name: 'Important', exact: true }).click();
    await page.getByText('Marked as important').waitFor();
  });

  await t.test('the extension shows exactly one browser notification', async () => {
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'poll' }));
    const delivery = await until('delivery', async () => (await get('/notifications')).items[0]?.deliveries.find((d) => d.channel === 'browser' && d.status === 'sent'));
    assert.equal(delivery.attempts, 1);
    assert.equal(Object.keys(await sw.evaluate(() => chrome.notifications.getAll())).length, 1);
    assert.equal((await get('/notifications')).items.length, 1);
    await popup.reload();
    await popup.getByText(/moved earlier by 5 days/).waitFor();
    await popup.setViewportSize({ width: 360, height: 520 });
    await shot(popup, '06-popup');
    await popup.close();
  });

  await t.test('webhook, summary and preferences work from the dashboard', async () => {
    const received = [];
    const hook = createServer((req, res) => (req.resume(), received.push(req.headers), res.end('ok')));
    hook.unref();
    await new Promise((r) => hook.listen(0, '127.0.0.1', r));
    await page.goto(`${APP}/app/integrations`);
    await page.getByRole('button', { name: 'Add an integration' }).click();
    await page.locator('dialog').getByText('Webhook', { exact: true }).click();
    await page.getByLabel('Address').fill(`http://127.0.0.1:${hook.address().port}/pulse`);
    await shot(page, '07-integration');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    assert.match(await page.locator('.banner code').textContent(), /^whsec_/);
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Send test' }).click();
    await page.locator('dialog').getByText('Delivered').waitFor();
    assert.match(received[0]['x-pulse-signature'], /^t=\d+,v1=/);
    await page.getByRole('button', { name: 'Close' }).click();
    await new Promise((r) => (hook.closeAllConnections(), hook.close(r)));

    await page.goto(`${APP}/app/insights`);
    await page.getByRole('button', { name: 'Summarize this week' }).click();
    await page.locator('dialog').getByText(/1 change/).waitFor();
    await shot(page, '08-summary');

    await page.goto(`${APP}/app/settings/notifications`);
    await page.getByRole('button', { name: 'Every week' }).click();
    await page.getByRole('button', { name: 'Save preferences' }).click();
    await page.getByText('Preferences saved').waitFor();
    assert.equal((await get('/notifications/preferences')).digest, 'weekly');

    await page.goto(`${APP}/app/monitors/${monitor.id}`);
    await page.getByRole('button', { name: 'Edit' }).first().click();
    await page.getByLabel('Only report changes that mention').fill('deadline, close');
    await shot(page, '09-edit');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('deadline, close').waitFor();
  });

  await t.test('filters narrow a list, show what is active and can be cleared', async () => {
    await page.goto(`${APP}/app/changes`);
    const found = page.locator('.found [role=status]');
    await page.getByText('1 change', { exact: true }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('zebra');
    await page.getByText('No changes match these filters').waitFor();
    assert.match(page.url(), /q=zebra/);
    await page.getByRole('button', { name: 'Remove filter search: “zebra”' }).click();
    await page.locator('.change').waitFor();
    assert.equal(await page.getByRole('searchbox').inputValue(), '');
    await page.getByLabel('Importance').selectOption('high');
    await page.getByLabel('Found').selectOption('7');
    await page.getByRole('button', { name: /^Important/ }).click();
    await page.waitForURL(/status=important/);
    await page.locator('.change').waitFor();
    assert.equal(await page.locator('.chip').count(), 2);
    await shot(page, '10-filters');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await page.waitForFunction(() => location.search === '');
    assert.equal(await found.textContent(), '1 change');
    await page.goto(`${APP}/app/monitors?q=nope`);
    await page.getByText('No monitors match these filters').waitFor();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.locator('.monitor .name a').waitFor();
  });

  await t.test('a long list can be paged to its end, and a page that no longer exists leads back', async () => {
    const [change] = (await get('/changes')).items;
    const TOTAL = 230;
    await page.route(/\/api\/v1\/changes\?/, (route) => {
      const q = new URL(route.request().url()).searchParams;
      const from = Number(q.get('offset') ?? 0);
      const n = Math.max(0, Math.min(Number(q.get('limit')), TOTAL - from));
      const items = Array.from({ length: n }, (_, i) => ({ ...change, id: crypto.randomUUID(), monitorName: `Page ${from + i + 1}` }));
      return route.fulfill({ json: { items, total: TOTAL, counts: { new: TOTAL } } });
    });
    await page.goto(`${APP}/app/changes`);
    const pages = page.getByRole('navigation', { name: 'Pages' });
    for (const range of ['1 to 50', '51 to 100', '101 to 150', '151 to 200', '201 to 230']) {
      await pages.getByText(`${range} of 230`).waitFor();
      if (range !== '201 to 230') await pages.getByRole('button', { name: 'Next' }).click();
    }
    await page.locator('.change', { hasText: 'Page 230' }).waitFor();
    assert.ok(await pages.getByRole('button', { name: 'Next' }).isDisabled());
    await page.goto(`${APP}/app/changes?page=99`);
    await pages.getByText('201 to 230 of 230').waitFor();
    await page.goto(`${APP}/app/changes?page=abc`);
    await pages.getByText('1 to 50 of 230').waitFor();
    await page.waitForTimeout(1500); // let the entrance animation finish
    await shot(page, '11-pages');
    await pages.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    await shot(page, '12-pager');
    await page.unroute(/\/api\/v1\/changes\?/);
  });

  await t.test('email confirmation and password reset work through the emailed links', async () => {
    const link = (path) => until(`the ${path} email`, async () => [...log.matchAll(new RegExp(`${APP}/${path}#token=[\\w-]+`, 'g'))].at(-1)?.[0]);
    await page.goto(await link('verify-email'));
    await page.getByRole('heading', { name: 'Email confirmed' }).waitFor();
    const visitor = await (await chromium.launch()).newContext();
    const p = await visitor.newPage();
    await p.goto(`${APP}/login`);
    await p.getByLabel('Email').fill('asha@example.test');
    await p.getByRole('link', { name: 'Forgot password?' }).click();
    await p.getByRole('heading', { name: 'Reset your password' }).waitFor();
    assert.equal(await p.getByLabel('Email').inputValue(), 'asha@example.test'); // carried over
    await p.getByRole('button', { name: 'Send reset link' }).click();
    await p.getByText('Check your inbox').waitFor();
    await p.goto(await link('reset-password'));
    await p.getByLabel('New password').fill('a-brand-new-password');
    await p.getByRole('button', { name: 'Change password' }).click();
    await p.getByText('Password changed').waitFor();
    await visitor.browser().close();
    await page.goto(`${APP}/app`); // the old session no longer works
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    await page.getByLabel('Email').fill('asha@example.test');
    await page.getByLabel('Password').fill('a-brand-new-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('heading', { name: 'Overview' }).waitFor();
  });

  await t.test('every dashboard page renders on desktop and mobile without errors', async () => {
    const changeId = (await get('/changes')).items[0].id;
    for (const [w, h, tag] of [[1280, 860, 'desktop'], [390, 844, 'mobile'], [1280, 860, 'light']]) {
      await page.setViewportSize({ width: w, height: h });
      if (tag === 'light') await page.getByRole('button', { name: 'Use the light theme' }).click();
      for (const path of ['', '/monitors', `/monitors/${monitor.id}`, '/changes', `/changes/${changeId}`, '/insights', '/integrations', '/timeline', '/collections', '/notifications', '/developers', '/settings', '/settings/notifications', '/settings/security', '/settings/data']) {
        await page.goto(`${APP}/app${path}`);
        await page.locator('h1').waitFor();
        await page.waitForFunction(() => !document.querySelector('.skeletons'));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(overflow <= 0, `${path} overflows by ${overflow}px on ${tag}`);
        // Guards against effects that refetch in a loop.
        let requests = 0;
        const count = (r) => r.url().includes('/api/') && requests++;
        page.on('request', count);
        await page.waitForTimeout(1000);
        page.off('request', count);
        assert.ok(requests <= 4, `${path} made ${requests} API requests in one idle second`);
        await page.screenshot({ path: join(SHOTS, `${tag}${(path || '/overview').replace(monitor.id, 'detail').replace(changeId, 'detail').replaceAll('/', '-')}.png`), fullPage: true });
      }
    }
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.keyboard.press('Control+k');
    const search = page.getByRole('combobox', { name: 'Search monitors and pages' });
    await search.waitFor({ timeout: 5000 }).catch(async (e) => {
      await shot(page, 'debug-palette');
      throw new Error(`${e.message} active=${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200) + ' dialogs=' + document.querySelectorAll('dialog').length)}`);
    });
    await search.fill('grad');
    await page.getByRole('option', { name: /Grad admissions/ }).waitFor();
    await page.keyboard.press('Enter');
    await page.waitForURL(`**/monitors/${monitor.id}`);
    assert.deepEqual(problems, []);
  });
});

test('the store build reads a page only after its toolbar button is clicked', { timeout: 60_000 }, async () => {
  execFileSync(process.execPath, ['build.mjs', '--store'], { cwd: join(ROOT, 'apps/extension'), env: { ...process.env, PULSE_SERVER_URL: 'https://pulse.example.com', STORE_BUILD_DIR: join(tmp, 'ext') } });
  const ext = join(tmp, 'ext/store');
  const store = await chromium.launchPersistentContext(join(tmp, 'store-profile'), { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--enable-unsafe-extension-debugging'] });
  try {
    const worker = store.serviceWorkers()[0] ?? (await store.waitForEvent('serviceworker'));
    assert.deepEqual((await worker.evaluate(() => chrome.permissions.getAll())).origins, ['https://pulse.example.com/*']);
    const p = await store.newPage();
    await p.goto(`${site.url}/admissions`);
    await p.bringToFront();
    const pick = () => worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['picker.js'] }).then(() => true, () => false);
    });
    assert.equal(await pick(), false);
    const cdp = await store.browser().newBrowserCDPSession();
    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    await cdp.send('Extensions.triggerAction', { id: new URL(worker.url()).host, targetId: targetInfos.find((t) => t.url.includes('/admissions')).targetId });
    await until('access to the page', pick, 10_000);
  } finally {
    await store.close();
  }
});
