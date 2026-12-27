import { createContext, useCallback, useContext, useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { ActivityDto, CapabilitiesDto, ChangeDto, MonitorDto, MonitorStatus, UserDto } from '@pulse/shared';
import { api, type Resource } from './api';
import { Icon, type IconName } from './icons';
import { Decode, morphTitle, reducedMotion, useSlider } from './motion';

/* ---------------------------------------------------------------- formatting */
const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
export function ago(iso: string | null): string {
  if (!iso) return 'never';
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 45) return s < 0 ? 'just now' : 'in a moment';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(s / 86400), 'day');
  return new Date(iso).toLocaleDateString();
}
export const full = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '');
export const words = (s: string) => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const every = (m: number) => (m < 60 ? `${m} minutes` : m === 60 ? 'hour' : m < 1440 ? `${m / 60} hours` : m === 1440 ? 'day' : 'week');
export const Time = ({ iso }: { iso: string | null }) => (iso ? <time dateTime={iso} title={full(iso)}>{ago(iso)}</time> : <>never</>);

export function dayLabel(iso: string): string {
  const d = new Date(iso);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(new Date()) - start(d)) / 86_400_000);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long' });
}

/* ------------------------------------------------------------------- session */
export interface SessionValue {
  user: UserDto;
  setUser: (u: UserDto | null) => void;
  caps: CapabilitiesDto;
}
export const Session = createContext<SessionValue | null>(null);
export const useSession = () => useContext(Session)!;

/* -------------------------------------------------------------------- toasts */
const ToastCtx = createContext<(msg: string, kind?: 'ok' | 'error') => void>(() => undefined);
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, set] = useState<Array<{ id: number; msg: string; kind: string; leaving?: boolean }>>([]);
  const push = useCallback((msg: string, kind: 'ok' | 'error' = 'ok') => {
    const id = Date.now() + Math.random();
    set((x) => [...x.slice(-2), { id, msg, kind }]);
    setTimeout(() => set((x) => x.map((t) => (t.id === id ? { ...t, leaving: true } : t))), 4750);
    setTimeout(() => set((x) => x.filter((t) => t.id !== id)), 5000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => <div key={t.id} className={`toast ${t.kind} ${t.leaving ? 'leaving' : ''}`}><Icon name={t.kind === 'error' ? 'warn' : 'check'} />{t.msg}</div>)}
      </div>
    </ToastCtx.Provider>
  );
}

/** Runs an async action with a busy flag; failures become a toast. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) toast(done);
      return true;
    } catch (e) {
      toast((e as Error).message, 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/* ---------------------------------------------------------------- primitives */
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'default' | 'primary' | 'ghost' | 'danger'; icon?: IconName };
export const Button = ({ variant = 'default', className = '', icon, children, ...p }: ButtonProps) => (
  <button type="button" {...p} className={`btn ${variant} ${icon && !children ? 'square' : ''} ${className}`}>{icon && <Icon name={icon} />}{children}</button>
);

export function Page({ title, sub, actions, back, children }: { title: string; sub?: ReactNode; actions?: ReactNode; back?: [label: string, to: string]; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · PULSE`;
  }, [title]);
  return (
    <main className="page" id="main">
      <header className="page-head">
        <div>
          {back && <Link className="back" to={back[1]}><Icon name="back" />{back[0]}</Link>}
          <h1>{title}</h1>
          {sub && <p className="muted">{sub}</p>}
        </div>
        {actions && <div className="row">{actions}</div>}
      </header>
      {children}
    </main>
  );
}

export const Card = ({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) => (
  <section className="card">
    {title && <div className="card-head"><h2>{title}</h2>{action}</div>}
    {children}
  </section>
);

const BEAT = 'M2 18h38l6-6 5 6h8l7-15 9 26 6-11h37';
export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className="empty">
    <svg viewBox="0 0 120 32" aria-hidden="true"><path d={BEAT} /><path className="run" pathLength="1" d={BEAT} /></svg>
    <h2>{title}</h2>
    {children}
  </div>
);

export const Field = ({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) => (
  <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
);

export const Options = ({ values, label = words }: { values: readonly string[]; label?: (v: string) => string }) => (
  <>{values.map((v) => <option key={v} value={v}>{label(v)}</option>)}</>
);

export const Segmented = <T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<[T, ReactNode]>; onChange: (v: T) => void }) => {
  const ref = useSlider<HTMLDivElement>('[aria-pressed=true]', value);
  return (
    <div className="seg" role="group" aria-label={label} ref={ref}>
      {options.map(([v, l]) => <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  );
};

export const Skeletons = () => <div className="skeletons" aria-busy="true" aria-label="Loading"><i /><i /><i /></div>;

/** Loading / error states, then content. Keeps showing the last data when a refresh fails. */
export function Load<T>({ res, children }: { res: Resource<T>; children: (data: T) => ReactNode }) {
  if (res.data) {
    return (
      <>
        {res.error && <div className="banner error" role="alert">Could not refresh: {res.error}</div>}
        {children(res.data)}
      </>
    );
  }
  if (res.error) return <div className="banner error row between" role="alert"><span>{res.error}</span><Button className="sm" onClick={res.reload}>Try again</Button></div>;
  return <Skeletons />;
}

const STATUS_LABEL: Record<MonitorStatus, string> = {
  active: 'Active', paused: 'Paused', checking: 'Checking', changed: 'Changed', error: 'Error', auth_required: 'Sign-in required', disabled: 'Disabled',
};
export const StatusPill = ({ status }: { status: MonitorStatus }) => <span className={`pill s-${status}`}><i aria-hidden="true" />{STATUS_LABEL[status]}</span>;
export const LevelPill = ({ level }: { level: string }) => <span className={`level l-${level}`}>{words(level)}</span>;

export function Dialog({ title, onClose, children, bare = false }: { title: string; onClose: () => void; children: ReactNode; bare?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => e.target === ref.current && onClose()}
    >
      {bare ? children : (
        <div className="dialog-body">
          <div className="card-head"><h2>{title}</h2><Button variant="ghost" icon="close" onClick={onClose} aria-label="Close" /></div>
          {children}
        </div>
      )}
    </dialog>
  );
}

export function Confirm({ title, body, action, onConfirm, onClose }: { title: string; body: ReactNode; action: string; onConfirm: () => Promise<unknown>; onClose: () => void }) {
  const { busy, run } = useAction();
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="stack">
        <p>{body}</p>
        <div className="row end">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={() => run(onConfirm)}>{action}</Button>
        </div>
      </div>
    </Dialog>
  );
}

export function Copy({ value, label = 'Copy' }: { value: string; label?: string }) {
  const toast = useToast();
  return <Button icon="copy" onClick={() => navigator.clipboard.writeText(value).then(() => toast('Copied'), () => toast('Copy failed. Select the text and copy it manually.', 'error'))}>{label}</Button>;
}

/** A secret that is shown a single time. */
export const Secret = ({ value, what }: { value: string; what: string }) => (
  <div className="banner note"><p>Copy this {what} now. It is not shown again.</p><div className="row"><code className="grow">{value}</code><Copy value={value} /></div></div>
);

/* -------------------------------------------------------------------- shared */
/** A watched value that visibly resolves into its new text when it changes. */
export const Quote = ({ text, from, kind, empty, scanning }: { text: string | null; from?: string | null; kind?: 'old' | 'new'; empty: string; scanning?: boolean }) => (
  <p className={`quote ${text ? (kind ?? '') : 'none'} ${scanning ? 'scanning' : ''}`}>{text ? <Decode text={text} from={from} /> : empty}</p>
);

/** The summary without its trailing monitor name, which the dashboard always shows next to it. */
export const headline = (c: ChangeDto) => (c.explanation?.summary ?? words(c.category)).replace(` in "${c.monitorName}"`, '');

const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const Delta = ({ before, after }: { before: string | null; after: string | null }) => {
  if (!before && !after) return null;
  return (
    <div className="delta">
      {before && <del>{clip(before)}</del>}
      {before && after && <Icon name="arrow" />}
      {after && <ins>{clip(after)}</ins>}
    </div>
  );
};

/** One tick per check, oldest first. Tall violet ticks are changes, red ticks are failures. */
export function PulseStrip({ checks, large }: { checks: MonitorDto['recentChecks']; large?: boolean }) {
  const count = (s: string) => checks.filter((c) => c.status === s).length;
  const label = checks.length ? `Last ${plural(checks.length, 'check')}: ${count('changed')} changed, ${count('failed')} failed` : 'No checks yet';
  const strip = (
    <div className={`pulse ${large ? 'lg' : ''}`} role="img" aria-label={label} title={label}>
      {Array.from({ length: Math.max(0, 24 - checks.length) }, (_, i) => <i key={`e${i}`} className="none" />)}
      {checks.map((c, i) => <i key={i} className={c.status} title={`${words(c.status)}, ${full(c.at)}`} />)}
    </div>
  );
  return large ? <div className="row" style={{ gap: 18 }}>{strip}<span className="muted small">{label}</span></div> : strip;
}

/** `leaves`: the list only holds unreviewed changes, so this row folds away once it is reviewed. */
export function ChangeRow({ c, onReviewed, leaves }: { c: ChangeDto; onReviewed?: () => void; leaves?: boolean }) {
  const { busy, run } = useAction();
  const [leaving, setLeaving] = useState(false);
  const review = (verdict: string, done: string) => run(async () => {
    await api(`/changes/${c.id}/feedback`, { method: 'POST', body: { verdict } });
    if (leaves && !reducedMotion()) {
      setLeaving(true);
      await new Promise((r) => setTimeout(r, 360));
    }
    onReviewed?.();
  }, done);
  return (
    <article className={`change ${c.status === 'new' ? 'unseen' : 'done'} ${leaving ? 'leaving' : ''}`}>
      <LevelPill level={c.importanceLevel} />
      <div className="body">
        <Link to={`/app/changes/${c.id}`} state={{ title: headline(c) }} viewTransition onClick={morphTitle}>{headline(c)}</Link>
        <Delta before={c.before} after={c.after} />
        <span className="muted small">{c.monitorName}{c.status !== 'new' && ` · ${words(c.status)}`}</span>
      </div>
      <div className="side-info">
        <span className="muted small nowrap"><Time iso={c.detectedAt} /></span>
        {c.status === 'new' && onReviewed && (
          <div className="review">
            <Button className="sm" variant="ghost" icon="flag" disabled={busy} aria-label="Mark as important" title="Important" onClick={() => review('important', 'Marked as important')} />
            <Button className="sm" variant="ghost" icon="mute" disabled={busy} aria-label="Mark as not important" title="Not important" onClick={() => review('not_important', 'Marked as not important')} />
            <Button className="sm" variant="ghost" icon="check" disabled={busy} aria-label="Mark as resolved" title="Resolved" onClick={() => review('resolved', 'Marked as resolved')} />
          </div>
        )}
      </div>
    </article>
  );
}

export const ActivityList = ({ items }: { items: ActivityDto[] }) => (
  <ol className="timeline">
    {items.map((a) => (
      <li key={a.id} className={`k-${a.kind.split('.')[0]} ${a.kind.endsWith('failed') ? 'bad' : ''}`}>
        <div className="grow">
          {a.kind === 'digest.created' ? <Link to="/app/insights">{a.message}</Link> : a.monitorId && a.kind !== 'monitor.deleted' ? <Link to={`/app/monitors/${a.monitorId}`}>{a.message}</Link> : a.message}
        </div>
        <span className="muted small nowrap"><Time iso={a.createdAt} /></span>
      </li>
    ))}
  </ol>
);

/** Splits a newest-first list into days. */
export function byDay<T>(items: T[], at: (t: T) => string): Array<[string, T[]]> {
  const out: Array<[string, T[]]> = [];
  for (const i of items) {
    const d = dayLabel(at(i));
    if (out.at(-1)?.[0] === d) out.at(-1)![1].push(i);
    else out.push([d, [i]]);
  }
  return out;
}
