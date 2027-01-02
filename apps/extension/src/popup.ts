/** Toolbar popup: connect, start monitoring the current page, review changes and manage monitors. */
import type { ChangeDto, MonitorDto } from '@pulse/shared';
import { call, FREQUENCY_OPTIONS, getConnection, h, select, setConnection, type Connection } from './client';

/** Set by build.mjs. A store build can be tied to one server; otherwise the user enters the address. */
declare const __FIXED_SERVER__: string;
declare const __DEFAULT_SERVER__: string;

const app = document.getElementById('app')!;
const STATUS: Record<string, string> = { active: 'Active', paused: 'Paused', checking: 'Checking', changed: 'Changed', error: 'Error', auth_required: 'Sign-in required', disabled: 'Disabled' };

const brand = () => h('h1', {}, h('img', { src: 'icons/32.png', alt: '' }), 'PULSE');
const errorBox = (msg: string) => h('p', { className: 'error', attrs: { role: 'alert' } }, msg);
const openTab = (url: string) => () => void chrome.tabs.create({ url }).then(() => window.close());

async function start(mode: 'element' | 'full_page', fail: (m: string) => void) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const r = await chrome.runtime.sendMessage({ type: 'start', tabId: tab?.id, mode });
  if (r?.ok) window.close();
  else fail('PULSE cannot run on this page. Browser pages and the Chrome Web Store are off limits to extensions.');
}

function connectView(message?: string) {
  const url = h('input', { value: __FIXED_SERVER__ || __DEFAULT_SERVER__, required: true, type: 'url', placeholder: 'https://pulse.example.com' });
  const visit = (path: string) => () => {
    if (url.reportValidity()) openTab(new URL(path, url.value).href)();
  };
  const key = h('input', { type: 'password', required: true, placeholder: 'pulse_…', autocomplete: 'off' });
  const submit = h('button', { type: 'submit', className: 'primary' }, 'Connect');
  const form = h(
    'form',
    {},
    brand(),
    h('p', { className: 'muted' }, 'Connect to your PULSE account with a key from your dashboard, under Developers.'),
    message ? errorBox(message) : null,
    __FIXED_SERVER__ ? null : h('label', {}, 'Server address', url),
    h('label', {}, 'Connection key', key),
    h('div', { className: 'row' }, submit, h('button', { type: 'button', onclick: visit('/app/developers') }, 'Get a key')),
    h(
      'p',
      { className: 'muted' },
      'When you create a monitor, PULSE sends the page’s address and the part you picked to this server, which then reads the page for you. ',
      h('button', { type: 'button', className: 'link', onclick: visit('/privacy') }, 'Privacy policy'),
    ),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void (async () => {
      submit.disabled = true;
      form.querySelector('.error')?.remove();
      try {
        const u = new URL(url.value);
        const local = ['localhost', '127.0.0.1'].includes(u.hostname);
        if (!local && u.protocol !== 'https:') throw new Error('Use an https address for a remote server.');
        // Answers at once when it is already granted. Without a port, the pattern covers every port.
        if (!(await chrome.permissions.request({ origins: [`${u.protocol}//${u.hostname}/*`] }))) throw new Error('PULSE needs permission to contact that server.');
        const base = { apiUrl: u.origin, apiKey: key.value.trim() };
        const me = await call<{ email: string; dashboardUrl: string }>(base, '/extension/whoami');
        await setConnection({ ...base, email: me.email, dashboardUrl: new URL(me.dashboardUrl).origin });
        void chrome.runtime.sendMessage({ type: 'poll' });
        await render();
      } catch (err) {
        form.insertBefore(errorBox((err as Error).message), form.querySelector('label'));
        submit.disabled = false;
      }
    })();
  });
  app.replaceChildren(form);
}

function monitorItem(conn: Connection, m: MonitorDto, fail: (m: string) => void): HTMLElement {
  const act = (fn: () => Promise<unknown>) => () => void fn().then(render, (e: Error) => fail(e.message));
  const item = h('div', { className: 'item' });
  const normal = () =>
    item.replaceChildren(
      h('div', { className: 'row between' }, h('strong', { className: 'grow clip' }, m.name), h('span', { className: `muted state ${m.status === 'error' ? 'error-state' : m.status}` }, STATUS[m.status] ?? m.status)),
      h('span', { className: 'muted clip' }, (m.lastError ?? m.currentValue ?? 'Waiting for first check').slice(0, 90)),
      h(
        'div',
        { className: 'row' },
        h('button', { className: 'small', onclick: act(() => call(conn, `/monitors/${m.id}`, { method: 'PATCH', body: { status: m.status === 'paused' ? 'active' : 'paused' } })) }, m.status === 'paused' ? 'Resume' : 'Pause'),
        h('button', { className: 'small', onclick: edit }, 'Edit'),
        h('button', { className: 'small', onclick: confirmDelete }, 'Delete'),
      ),
    );
  const confirmDelete = () =>
    item.replaceChildren(
      h('span', {}, `Delete “${m.name}”?`),
      h('div', { className: 'row' }, h('button', { className: 'small', onclick: act(() => call(conn, `/monitors/${m.id}`, { method: 'DELETE' })) }, 'Delete'), h('button', { className: 'small', onclick: normal }, 'Keep')),
    );
  const edit = () => {
    const name = h('input', { value: m.name, maxLength: 120, required: true, attrs: { 'aria-label': 'Name' } });
    const freq = select(FREQUENCY_OPTIONS.map(([v, l]) => [v, `Every ${l}`]), m.intervalMinutes, 'Check every');
    const form = h('form', {}, name, freq, h('div', { className: 'row' }, h('button', { type: 'submit', className: 'small' }, 'Save'), h('button', { type: 'button', className: 'small', onclick: normal }, 'Cancel')));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      act(() => call(conn, `/monitors/${m.id}`, { method: 'PATCH', body: { name: name.value, intervalMinutes: Number(freq.value) } }))();
    });
    item.replaceChildren(form);
    name.focus();
  };
  normal();
  return item;
}

async function render() {
  const conn = await getConnection();
  if (!conn) return connectView();
  const errors = h('div');
  const fail = (m: string) => errors.replaceChildren(errorBox(m));
  const changes = h('div', { className: 'list' }, h('span', { className: 'muted' }, 'Loading…'));
  const monitors = h('div', { className: 'list' }, h('span', { className: 'muted' }, 'Loading…'));
  app.replaceChildren(
    h('div', { className: 'row between' }, brand(), h('button', { className: 'link', onclick: openTab(`${conn.dashboardUrl}/app`) }, 'Open dashboard')),
    h('div', { className: 'row' }, h('button', { className: 'primary', onclick: () => void start('element', fail) }, 'Pick something on this page'), h('button', { onclick: () => void start('full_page', fail) }, 'Whole page')),
    errors,
    h('section', {}, h('h2', {}, 'Recent changes'), changes),
    h('section', {}, h('h2', {}, 'Monitors'), monitors),
    h('div', { className: 'row between muted' }, h('span', { className: 'grow' }, conn.email), h('button', { className: 'link', onclick: () => void setConnection(null).then(() => (void chrome.action.setBadgeText({ text: '' }), connectView())) }, 'Disconnect')),
  );
  try {
    const [c, m] = await Promise.all([call<{ items: ChangeDto[] }>(conn, '/changes?limit=5'), call<{ items: MonitorDto[] }>(conn, '/monitors?limit=50')]);
    changes.replaceChildren(
      ...(c.items.length
        ? c.items.map((x) => h('div', { className: 'item' }, h('button', { className: 'link', onclick: openTab(`${conn.dashboardUrl}/app/changes/${x.id}`) }, x.explanation?.summary ?? x.category), h('span', { className: `muted level ${x.importanceLevel}` }, `${x.monitorName}, ${new Date(x.detectedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`)))
        : [h('span', { className: 'muted' }, 'No changes yet.')]),
    );
    monitors.replaceChildren(...(m.items.length ? m.items.map((x) => monitorItem(conn, x, fail)) : [h('span', { className: 'muted' }, 'Nothing monitored yet. Pick something on this page to start.')]));
  } catch (err) {
    fail((err as Error).message);
    changes.replaceChildren();
    monitors.replaceChildren();
  }
}

void render();
