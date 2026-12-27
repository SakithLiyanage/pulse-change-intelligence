/**
 * Injected on demand (activeTab). Lets the user pick an element, previews it and creates a monitor.
 * All UI lives in a closed shadow root, and only trusted (real) user events are honoured, so page
 * scripts can neither read the panel nor click it.
 */
import type { CreateMonitorInput, MonitorDto } from '@pulse/shared';
import { FREQUENCY_OPTIONS, h, select } from './client';
import { fingerprint, guessType, isSensitive, visibleText } from './fingerprint';

const CSS = `
:host{all:initial;color-scheme:dark light;--bg:#11151f;--sunken:#0c1018;--raised:#181d2a;--line:#222836;--strong:#343c50;--ink:#eceef4;--muted:#9ba4b7;--accent:#8b7cf6;--solid:#6654dc;--bad:#f07272;--shadow:0 16px 48px #000a}
@media (prefers-color-scheme:light){:host{--bg:#fff;--sunken:#f7f8fb;--raised:#f0f2f7;--line:#e0e4ed;--strong:#c3cad9;--ink:#171b27;--muted:#596277;--accent:#6a58e6;--solid:#5a49d0;--bad:#c23434;--shadow:0 16px 48px #1a203340}}
*{box-sizing:border-box;font:13px/1.45 system-ui,"Segoe UI",sans-serif}
.box{position:fixed;pointer-events:none;border:2px solid #8b7cf6;background:#8b7cf61f;border-radius:6px;transition:all .07s;display:none}
.box.blocked{border-color:#ef6a6a;background:#ef6a6a1f}
.hint,.panel{position:fixed;background:var(--bg);color:var(--ink);border:1px solid var(--strong);box-shadow:var(--shadow)}
.hint{top:16px;left:50%;transform:translateX(-50%);border-radius:12px;padding:10px 16px;max-width:calc(100vw - 32px)}
.panel{top:16px;right:16px;width:350px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);overflow:auto;border-radius:16px;padding:18px;display:grid;gap:13px}
h2{font-size:16px;font-weight:600;letter-spacing:-.01em;margin:0}p{margin:0}.muted{color:var(--muted)}
.preview{font-family:ui-monospace,Consolas,monospace;background:var(--sunken);border:1px solid var(--line);border-radius:9px;padding:10px 12px;max-height:108px;overflow:auto;overflow-wrap:anywhere}
label{display:grid;gap:5px;font-weight:500}
input,select,textarea{color:var(--ink);background:var(--sunken);border:1px solid var(--line);border-radius:9px;padding:8px 10px;width:100%}
.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}.row{display:flex;gap:8px;justify-content:flex-end}
button{font-weight:500;color:var(--ink);background:var(--raised);border:1px solid var(--line);border-radius:9px;padding:8px 14px;cursor:pointer}
button:hover{border-color:var(--strong)}button.primary{background:var(--solid);border-color:transparent;color:#fff}button:disabled{opacity:.5}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.hint,.panel{animation:in .3s cubic-bezier(.2,.8,.2,1)}@keyframes in{from{opacity:0;translate:0 -10px}}button{transition:border-color .15s,transform .15s}button:active{transform:scale(.97)}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
.error{border:1px solid var(--bad);border-radius:9px;padding:9px 11px}`;

const g = globalThis as unknown as { __pulseMode?: string; __pulseStop?: () => void };
g.__pulseStop?.(); // a second activation replaces the first

const host = document.createElement('pulse-picker');
host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
const root = host.attachShadow({ mode: 'closed' });
root.append(h('style', { textContent: CSS }));
document.documentElement.append(host);

const box = h('div', { className: 'box' });
const hint = h('div', { className: 'hint', attrs: { role: 'status' } }, 'Click what you want to watch. ↑ selects the surrounding block, Esc cancels.');
let current: Element | null = null;

function outline(el: Element | null) {
  current = el;
  if (!el) return void (box.style.display = 'none');
  const r = el.getBoundingClientRect();
  Object.assign(box.style, { display: 'block', left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
  box.classList.toggle('blocked', isSensitive(el));
}

const onMove = (e: MouseEvent) => {
  const el = e.composedPath()[0];
  // Shadow DOM content is not visible to the backend's HTML parser: use its host instead.
  const target = el instanceof Element ? (el.getRootNode() instanceof ShadowRoot ? (e.target as Element) : el) : null;
  if (target && target !== document.documentElement && target !== document.body) outline(target);
};
const swallow = (e: Event) => {
  e.preventDefault();
  e.stopImmediatePropagation();
};
const onClick = (e: MouseEvent) => {
  swallow(e);
  if (!e.isTrusted || !current) return;
  if (isSensitive(current)) return void (hint.textContent = 'Form fields can hold private data, so they cannot be monitored. Pick something else.');
  if (!visibleText(current)) return void (hint.textContent = 'That element has no text to watch. Pick something else.');
  stopPicking();
  panel(current);
};
const onKey = (e: KeyboardEvent) => {
  if (e.key === 'Escape') swallow(e), stop();
  else if (e.key === 'ArrowUp' && current?.parentElement && current.parentElement !== document.body) swallow(e), outline(current.parentElement);
  else if (e.key === 'Enter' && current && !isSensitive(current) && visibleText(current)) swallow(e), stopPicking(), panel(current);
};
const reposition = () => outline(current);
const PRESS = ['mousedown', 'mouseup', 'pointerdown', 'pointerup'] as const;

function startPicking() {
  root.append(box, hint);
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', reposition, true);
  for (const t of PRESS) document.addEventListener(t, swallow, true);
}
function stopPicking() {
  hint.remove();
  document.removeEventListener('mousemove', onMove, true);
  document.removeEventListener('click', onClick, true);
  document.removeEventListener('keydown', onKey, true);
  document.removeEventListener('scroll', reposition, true);
  for (const t of PRESS) document.removeEventListener(t, swallow, true);
}
function stop() {
  stopPicking();
  host.remove();
  delete g.__pulseStop;
}
g.__pulseStop = stop;

function panel(el: Element | null) {
  const text = el ? visibleText(el) : '';
  const name = h('input', { value: document.title.slice(0, 120) || location.hostname, maxLength: 120, required: true });
  const type = select([['general', 'Any change'], ['price', 'Price'], ['deadline', 'Deadline'], ['job', 'Jobs'], ['documentation', 'Documentation'], ['research', 'Research']], el ? guessType(text) : 'general', 'What to look for');
  const freq = select(FREQUENCY_OPTIONS, 60, 'Check every');
  const notes = h('textarea', { maxLength: 1000, rows: 2, placeholder: 'Optional' });
  const submit = h('button', { type: 'submit', className: 'primary' }, 'Start monitoring');
  const error = h('p', { className: 'error', hidden: true, attrs: { role: 'alert' } });
  const form = h(
    'form',
    { className: 'panel', attrs: { 'aria-label': 'New PULSE monitor' } },
    h('h2', {}, el ? 'Monitor this information' : 'Monitor this page'),
    el ? h('div', { className: 'preview' }, text.slice(0, 600)) : h('p', { className: 'muted' }, 'Watches the main content of the page and ignores menus, footers and ads.'),
    h('label', {}, 'Name', name),
    h('div', { className: 'two' }, h('label', {}, 'Look for', type), h('label', {}, 'Check every', freq)),
    h('label', {}, 'Notes', notes),
    h('p', { className: 'muted' }, 'PULSE’s server visits this page itself, without your sign-in or cookies.'),
    error,
    h('div', { className: 'row' }, el && h('button', { type: 'button', onclick: () => (form.remove(), startPicking()) }, 'Pick again'), h('button', { type: 'button', onclick: stop }, 'Cancel'), submit),
  );
  form.style.pointerEvents = 'auto';
  // Keep page keyboard shortcuts from reacting to typing in the panel.
  for (const t of ['keydown', 'keyup', 'keypress'] as const) form.addEventListener(t, (e) => (e.stopPropagation(), e.key === 'Escape' && stop()));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!e.isTrusted) return;
    submit.disabled = true;
    error.hidden = true;
    const monitor: CreateMonitorInput = {
      name: name.value.trim(),
      url: location.href,
      type: type.value as CreateMonitorInput['type'],
      intervalMinutes: Number(freq.value),
      mode: el ? 'element' : 'full_page',
      ...(notes.value.trim() ? { instructions: notes.value.trim() } : {}),
      ...(el ? { fingerprint: fingerprint(el), selectedText: text.slice(0, 2000) } : {}),
    };
    chrome.runtime.sendMessage({ type: 'create', monitor }).then(
      (r: { ok: boolean; error?: string; data?: MonitorDto }) => {
        if (!r.ok) {
          error.textContent = r.error ?? 'Something went wrong.';
          error.hidden = false;
          submit.disabled = false;
          return;
        }
        box.remove();
        form.replaceChildren(h('h2', {}, 'Monitoring started'), h('p', {}, `PULSE will tell you when “${r.data!.name}” meaningfully changes.`), h('div', { className: 'row' }, h('button', { type: 'button', className: 'primary', onclick: stop }, 'Done')));
        form.querySelector('button')?.focus();
      },
      () => {
        error.textContent = 'The extension was updated. Reload this page and try again.';
        error.hidden = false;
      },
    );
  });
  root.append(form);
  name.focus();
  name.select();
}

if (g.__pulseMode === 'full_page') panel(null);
else startPicking();
