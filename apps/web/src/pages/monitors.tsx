import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { FREQUENCIES, IMPORTANCE_LEVELS, MONITOR_TYPES, RENDERING, SENSITIVITIES, USER_IMPORTANCE, type ChangeDto, type CheckRunDto, type CollectionDto, type MonitorDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { PriceChart, type PricePoint } from '../charts';
import { FilterBar, useFilters } from '../filters';
import { Icon, type IconName } from '../icons';
import { morphTitle } from '../motion';
import { Button, Card, ChangeRow, Confirm, Dialog, Empty, every, Field, Load, Options, Page, plural, PulseStrip, Quote, StatusPill, Time, useAction, useSession, words } from '../ui';

export const TYPE_INFO: Record<string, { label: string; hint: string }> = {
  general: { label: 'Anything', hint: 'Any text on any page' },
  price: { label: 'Prices', hint: 'Price moves and stock' },
  deadline: { label: 'Deadlines', hint: 'Dates that move or appear' },
  job: { label: 'Jobs', hint: 'New and removed listings' },
  documentation: { label: 'Documentation', hint: 'Versions and breaking changes' },
  research: { label: 'Research', hint: 'New and revised papers' },
};
const RENDER_LABEL: Record<string, string> = { auto: 'Decide automatically', always: 'Always use a browser', never: 'Never use a browser' };
const list = (s: string, sep: RegExp) => [...new Set(s.split(sep).map((x) => x.trim()).filter(Boolean))];

export function MonitorDialog({ monitor, initialType, onClose, onSaved }: { monitor?: MonitorDto; initialType?: string; onClose: () => void; onSaved: (m: MonitorDto) => void }) {
  const { user, caps } = useSession();
  const [f, set] = useState({
    name: monitor?.name ?? '',
    url: monitor?.url ?? '',
    type: monitor?.type ?? initialType ?? user.interests[0] ?? 'general',
    intervalMinutes: monitor?.intervalMinutes ?? 60,
    sensitivity: monitor?.sensitivity ?? 'medium',
    importance: monitor?.importance ?? 'normal',
    notifyMinLevel: monitor?.notifyMinLevel ?? 'low',
    rendering: monitor?.rendering ?? 'auto',
    keywords: monitor?.keywords.join(', ') ?? '',
    ignoreKeywords: monitor?.ignoreKeywords.join(', ') ?? '',
    ignoreSelectors: monitor?.ignoreSelectors.join('\n') ?? '',
    instructions: monitor?.instructions ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const bind = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => set({ ...f, [k]: k === 'intervalMinutes' ? Number(e.target.value) : e.target.value }) });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { url, name, ...rest } = f;
      const body = { ...rest, keywords: list(f.keywords, /,/), ignoreKeywords: list(f.ignoreKeywords, /,/), ignoreSelectors: list(f.ignoreSelectors, /\n/) };
      const address = /^[a-z][a-z0-9+.-]*:/i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
      onSaved(
        monitor
          ? await api<MonitorDto>(`/monitors/${monitor.id}`, { method: 'PATCH', body: { name, ...body } })
          : await api<MonitorDto>('/monitors', { method: 'POST', body: { ...body, url: address, name: name.trim() || address.replace(/^https?:\/\//, '').slice(0, 100) } }),
      );
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog title={monitor ? 'Edit monitor' : 'New monitor'} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        {error && <div className="banner error" role="alert">{error}</div>}
        {!monitor && <Field label="Page address" hint="Watches the main content. To watch one element, use the browser extension."><input {...bind('url')} required autoFocus placeholder="https://example.com/admissions" inputMode="url" /></Field>}
        <fieldset className="choices">
          <legend className="sr">What to look for</legend>
          {MONITOR_TYPES.slice().sort((a) => (a === 'general' ? -1 : 0)).map((t) => (
            <label key={t} className="choice" title={TYPE_INFO[t]!.hint}><input type="radio" name="type" value={t} checked={f.type === t} onChange={bind('type').onChange} /><Icon name={t as IconName} />{TYPE_INFO[t]!.label}</label>
          ))}
        </fieldset>
        <div className="grid2">
          <Field label="Name"><input {...bind('name')} maxLength={120} required={Boolean(monitor)} placeholder={monitor ? '' : 'Optional'} /></Field>
          <Field label="Check every"><select {...bind('intervalMinutes')}><Options values={FREQUENCIES.map(String)} label={(v) => every(Number(v))} /></select></Field>
        </div>
        <details open={Boolean(monitor)}>
          <summary>More options</summary>
          <div className="stack">
            <div className="grid2">
              <Field label="Only report changes that mention" hint="Separate words with commas."><input {...bind('keywords')} placeholder="deadline, fee" /></Field>
              <Field label="Ignore changes that mention"><input {...bind('ignoreKeywords')} placeholder="sponsored" /></Field>
              <Field label="How important is this?"><select {...bind('importance')}><Options values={USER_IMPORTANCE} /></select></Field>
              <Field label="Alert me from"><select {...bind('notifyMinLevel')}><Options values={IMPORTANCE_LEVELS} /></select></Field>
              <Field label="Sensitivity" hint="Low skips small wording edits."><select {...bind('sensitivity')}><Options values={SENSITIVITIES} /></select></Field>
              {caps.browserRendering && <Field label="Pages that need JavaScript"><select {...bind('rendering')}><Options values={RENDERING} label={(v) => RENDER_LABEL[v]!} /></select></Field>}
            </div>
            <Field label="Parts of the page to skip" hint="CSS selectors, one per line."><textarea {...bind('ignoreSelectors')} placeholder=".related-articles" spellCheck={false} /></Field>
            <Field label="Notes" hint={caps.ai ? 'Given to the AI as context.' : undefined}><textarea {...bind('instructions')} maxLength={1000} /></Field>
          </div>
        </details>
        <div className="row end"><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" disabled={busy}>{monitor ? 'Save changes' : 'Start monitoring'}</Button></div>
      </form>
    </Dialog>
  );
}

const STATUSES = ['active', 'changed', 'checking', 'paused', 'error', 'auth_required'];

export function Monitors() {
  const f = useFilters('q', 'status', 'type', 'collectionId');
  const { params } = f;
  const [picked, setPicked] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { busy, run } = useAction();
  const go = useNavigate();
  const page = Number(params.get('page') ?? 0);
  const query = new URLSearchParams(params);
  query.delete('page');
  query.set('limit', '50');
  query.set('offset', String(page * 50));
  const res = useApi<{ items: MonitorDto[]; total: number }>(`/monitors?${query}`, 10_000, true);
  const collections = useApi<CollectionDto[]>('/collections').data ?? [];
  useEffect(() => setPicked([]), [params]);

  const bulk = async (action: string) => {
    const r = await api<{ results: Array<{ ok: boolean }> }>('/monitors/bulk', { method: 'POST', body: { ids: picked, action } });
    setPicked([]);
    res.reload();
    const failed = r.results.filter((x) => !x.ok).length;
    if (failed) throw new Error(`${failed} of ${r.results.length} monitors could not be updated.`);
  };
  const addTo = (id: string) => run(async () => {
    await api(`/collections/${id}/monitors`, { method: 'POST', body: { monitorIds: picked } });
    setPicked([]);
    res.reload();
  }, 'Added to collection');
  return (
    <Page title="Monitors">
      <FilterBar
        filters={f}
        search="Search by name or address"
        defs={[
          { key: 'status', name: 'Status', any: 'Any status', options: STATUSES.map((s) => [s, s === 'auth_required' ? 'Sign-in required' : words(s)]) },
          { key: 'type', name: 'Type', any: 'Any type', options: MONITOR_TYPES.map((t) => [t, TYPE_INFO[t]!.label]) },
          ...(collections.length ? [{ key: 'collectionId', name: 'Collection', any: 'Any collection', options: collections.map((c): [string, string] => [c.id, c.name]) }] : []),
        ]}
        sort={[['created', 'Newest first'], ['name', 'By name'], ['last_changed', 'Last changed'], ['last_checked', 'Last checked']]}
        found={res.data ? plural(res.data.total, 'page') : undefined}
      />
      {picked.length > 0 && (
        <div className="banner note row" role="region" aria-label="Bulk actions">
          <span className="grow">{picked.length} selected</span>
          <Button className="sm" disabled={busy} onClick={() => run(() => bulk('check_now'), 'Checks queued')}>Check now</Button>
          <Button className="sm" disabled={busy} onClick={() => run(() => bulk('pause'), 'Paused')}>Pause</Button>
          <Button className="sm" disabled={busy} onClick={() => run(() => bulk('resume'), 'Resumed')}>Resume</Button>
          {collections.length > 0 && <select aria-label="Add selected to collection" style={{ width: 'auto' }} value="" onChange={(e) => void addTo(e.target.value)}><option value="">Add to collection…</option>{collections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>}
          <Button className="sm" variant="danger" onClick={() => setDeleting(true)}>Delete</Button>
        </div>
      )}
      <Load res={res}>{(d) => d.items.length === 0 ? (
        <Card>{f.active
          ? <Empty title="No monitors match these filters"><Button onClick={f.clear}>Clear filters</Button></Empty>
          : <Empty title="Nothing is being monitored yet"><p>Add a page by address, or use the browser extension to pick one element.</p><Button variant="primary" icon="plus" onClick={() => setCreating(true)}>New monitor</Button></Empty>}</Card>
      ) : (
        <>
          <div className={`monitors ${res.stale ? 'stale' : ''}`} aria-busy={res.stale}>
            <div className="monitor head">
              <input type="checkbox" aria-label="Select all" checked={picked.length === d.items.length} onChange={(e) => setPicked(e.target.checked ? d.items.map((m) => m.id) : [])} />
              <span>Monitor</span><span>Current value</span><span>Last 24 checks</span><span style={{ textAlign: 'right' }}>Status</span>
            </div>
            {d.items.map((m) => (
              <article className="monitor" key={m.id}>
                <input type="checkbox" aria-label={`Select ${m.name}`} checked={picked.includes(m.id)} onChange={() => setPicked((p) => (p.includes(m.id) ? p.filter((x) => x !== m.id) : [...p, m.id]))} />
                <div className="name">
                  <Link className="clip" to={`/app/monitors/${m.id}`} state={{ title: m.name }} viewTransition onClick={morphTitle}>{m.name}</Link>
                  <span className="tags"><span>{m.host}</span><span>every {every(m.intervalMinutes)}</span>{m.collections.map((c) => <span key={c.id}><i className="swatch" style={{ background: c.color }} />{c.name}</span>)}</span>
                </div>
                <div className={`now ${m.currentValue ? '' : 'muted'}`}>{m.currentValue ?? 'Waiting for the first check'}</div>
                <PulseStrip checks={m.recentChecks} />
                <div className="when"><StatusPill status={m.status} /><span className="muted small nowrap"><Time iso={m.lastCheckedAt} /></span></div>
              </article>
            ))}
          </div>
          {d.total > 50 && <div className="row end"><span className="muted">{page * 50 + 1} to {Math.min(d.total, page * 50 + 50)} of {d.total}</span><Button disabled={!page} onClick={() => f.set('page', String(page - 1))}>Previous</Button><Button disabled={(page + 1) * 50 >= d.total} onClick={() => f.set('page', String(page + 1))}>Next</Button></div>}
        </>
      )}</Load>
      {creating && <MonitorDialog onClose={() => setCreating(false)} onSaved={(m) => go(`/app/monitors/${m.id}`)} />}
      {deleting && <Confirm title="Delete monitors" action={`Delete ${picked.length}`} body={`Delete ${plural(picked.length, 'monitor')}? Their change history will no longer be visible.`} onClose={() => setDeleting(false)} onConfirm={async () => { await bulk('delete'); setDeleting(false); }} />}
    </Page>
  );
}

const RUN_LABEL: Record<CheckRunDto['status'], string> = { running: 'Running', baseline: 'First snapshot', unchanged: 'No change', changed: 'Changed', failed: 'Failed', skipped: 'Skipped' };

export function MonitorDetail() {
  const title = (useLocation().state as { title?: string } | null)?.title;
  const { id = '' } = useParams();
  const go = useNavigate();
  const { busy, run } = useAction();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const res = useApi<MonitorDto>(`/monitors/${id}`, 4000);
  const checks = useApi<CheckRunDto[]>(`/monitors/${id}/checks`);
  const changes = useApi<{ items: ChangeDto[] }>(`/monitors/${id}/changes`);
  const history = useApi<PricePoint[]>(res.data?.type === 'price' ? `/monitors/${id}/history` : null);
  const checkedAt = res.data?.lastCheckedAt;
  useEffect(() => {
    checks.reload();
    changes.reload();
    history.reload();
  }, [checkedAt]);
  const patch = (status: 'active' | 'paused') => run(async () => { await api(`/monitors/${id}`, { method: 'PATCH', body: { status } }); res.reload(); }, status === 'paused' ? 'Paused' : 'Resumed');
  const check = () => run(async () => {
    const r = await api<{ queued: boolean }>(`/monitors/${id}/check`, { method: 'POST' });
    if (!r.queued) throw new Error('Already checked within the last minute.');
    res.reload();
  }, 'Check queued');
  const back: [string, string] = ['Monitors', '/app/monitors'];

  if (!res.data) return <Page title={title ?? 'Monitor'} back={back}><Load res={res}>{() => null}</Load></Page>;
  const m = res.data;
  const rows: Array<[string, React.ReactNode]> = [
    ['Watching', m.mode === 'element' ? 'One element' : 'Main page content'],
    ['Type', TYPE_INFO[m.type]!.label],
    ['Checks', `Every ${every(m.intervalMinutes)}`],
    ['Sensitivity', words(m.sensitivity)],
    ['Importance', words(m.importance)],
    ['Alerts from', words(m.notifyMinLevel)],
    ...(m.rendering === 'always' ? [['Loaded with', 'A browser, for JavaScript'] as [string, string]] : []),
    ...(m.keywords.length ? [['Only', m.keywords.join(', ')] as [string, string]] : []),
    ...(m.ignoreKeywords.length ? [['Ignoring', m.ignoreKeywords.join(', ')] as [string, string]] : []),
    ...(m.ignoreSelectors.length ? [['Skipping', <code key="s">{m.ignoreSelectors.join(', ')}</code>] as [string, React.ReactNode]] : []),
    ...(m.collections.length ? [['Collections', m.collections.map((c) => c.name).join(', ')] as [string, string]] : []),
    ...(m.instructions ? [['Notes', m.instructions] as [string, string]] : []),
  ];
  return (
    <Page
      title={m.name}
      back={back}
      sub={<span className="row"><StatusPill status={m.status} /><a className="link" style={{ overflowWrap: 'anywhere' }} href={m.url} target="_blank" rel="noreferrer noopener">{m.url}</a></span>}
      actions={<>
        {m.status === 'paused'
          ? <Button variant="primary" icon="play" disabled={busy} onClick={() => patch('active')}>Resume</Button>
          : <><Button variant="primary" icon="refresh" disabled={busy || m.status === 'checking'} onClick={check}>Check now</Button><Button icon="pause" aria-label="Pause" title="Pause" disabled={busy} onClick={() => patch('paused')} /></>}
        <Button icon="edit" onClick={() => setEditing(true)}>Edit</Button>
        <Button icon="trash" variant="danger" aria-label="Delete" title="Delete" onClick={() => setDeleting(true)} />
      </>}
    >
      {m.lastError && <div className="banner error" role="alert">{m.lastError}</div>}
      <section className="card stack">
        <div className="row between"><h2>On the page now</h2><span className="muted small">Checked <Time iso={m.lastCheckedAt} />{m.nextCheckAt && <>, next <Time iso={m.nextCheckAt} /></>}</span></div>
        <Quote text={m.currentValue} empty="The first check starts within a few seconds." scanning={m.status === 'checking'} />
        {m.previousValue && <p className="muted small">Before that: {m.previousValue.slice(0, 200)}</p>}
        <PulseStrip checks={m.recentChecks} large />
      </section>
      <div className="cols">
        <div className="stack">
          {history.data && history.data.length > 1 && <Card title="Price history"><PriceChart points={history.data} /></Card>}
          <div className="section-head"><h2>Changes</h2></div>
          <Load res={changes}>{(d) => d.items.length
            ? <div className="changes">{d.items.map((c) => <ChangeRow key={c.id} c={c} onReviewed={() => (changes.reload(), window.dispatchEvent(new Event('pulse:seen')))} />)}</div>
            : <Card><Empty title="No changes yet"><p>PULSE compares each check with the one before it.</p></Empty></Card>}</Load>
        </div>
        <div className="stack">
          <Card title="Setup" action={<button type="button" className="link" onClick={() => setEditing(true)}>Edit</button>}><dl>{rows.map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd>{v}</dd></div>)}</dl></Card>
          <Card title="Recent checks">
            <Load res={checks}>{(d) => d.length ? (
              <div className="list">{d.slice(0, 10).map((r) => (
                <div className="item" key={r.id}><div className="grow"><strong>{RUN_LABEL[r.status]}</strong><span className="muted small">{r.errorMessage ?? [r.httpStatus && `HTTP ${r.httpStatus}`, r.durationMs !== null && `${r.durationMs} ms`].filter(Boolean).join(', ')}</span></div><span className="muted small nowrap"><Time iso={r.startedAt} /></span></div>
              ))}</div>
            ) : <span className="muted">None yet.</span>}</Load>
          </Card>
        </div>
      </div>
      {editing && <MonitorDialog monitor={m} onClose={() => setEditing(false)} onSaved={() => (setEditing(false), res.reload())} />}
      {deleting && <Confirm title="Delete monitor" action="Delete monitor" body={`Delete “${m.name}”? Its change history will no longer be visible.`} onClose={() => setDeleting(false)} onConfirm={async () => { await api(`/monitors/${id}`, { method: 'DELETE' }); go('/app/monitors'); }} />}
    </Page>
  );
}
