import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import type { ChangeDto, MonitorDto, NotificationDto } from '@pulse/shared';
import { api, useApi } from './api';
import { Icon, type IconName } from './icons';
import { MonitorDialog } from './pages/monitors';
import { useSlider } from './motion';
import { setTheme, useTheme } from './theme';
import { Button, Dialog, useAction, useSession } from './ui';

type Item = [label: string, to: string, icon: IconName];
const NAV: Item[][] = [
  [['Overview', '/app', 'overview'], ['Changes', '/app/changes', 'changes'], ['Monitors', '/app/monitors', 'monitors'], ['Insights', '/app/insights', 'insights']],
  [['Timeline', '/app/timeline', 'timeline'], ['Collections', '/app/collections', 'collections']],
  [['Integrations', '/app/integrations', 'integrations'], ['Developers', '/app/developers', 'developers']],
];
const PAGES: Item[] = [...NAV.flat(), ['Notifications', '/app/notifications', 'bell'], ['Settings', '/app/settings', 'settings']];

function Palette({ onClose, onCreate }: { onClose: () => void; onCreate: () => void }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const go = useNavigate();
  const { shown } = useTheme();
  const monitors = useApi<{ items: MonitorDto[] }>('/monitors?limit=200').data?.items ?? [];
  const match = (s: string) => s.toLowerCase().includes(q.trim().toLowerCase());
  const items = [
    { label: 'New monitor', hint: 'Action', icon: 'plus' as IconName, run: onCreate },
    ...PAGES.map(([label, to, icon]) => ({ label, hint: 'Page', icon, run: () => go(to) })),
    { label: `Use the ${shown === 'dark' ? 'light' : 'dark'} theme`, hint: 'Action', icon: (shown === 'dark' ? 'sun' : 'moon') as IconName, run: () => setTheme(shown === 'dark' ? 'light' : 'dark') },
    ...monitors.map((m) => ({ label: m.name, hint: m.host, icon: m.type as IconName, run: () => go(`/app/monitors/${m.id}`) })),
  ].filter((i) => match(i.label) || match(i.hint)).slice(0, 30);
  const active = Math.min(sel, items.length - 1);
  const list = useSlider<HTMLUListElement>('[aria-selected=true]', `${active}:${items.length}:${q}`);
  const pick = (i: number) => {
    onClose();
    items[i]?.run();
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') setSel(Math.min(active + 1, items.length - 1));
    else if (e.key === 'ArrowUp') setSel(Math.max(active - 1, 0));
    else if (e.key === 'Enter') pick(active);
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    document.getElementById(`cmd-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  return (
    <Dialog title="Command palette" onClose={onClose} bare>
      <div className="palette">
        <input autoFocus role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={items.length ? `cmd-${active}` : undefined} aria-label="Search monitors and pages" placeholder="Search monitors and pages" value={q} onChange={(e) => (setQ(e.target.value), setSel(0))} onKeyDown={key} />
        <ul ref={list} role="listbox" id="palette-list" aria-label="Results">
          {items.map((i, n) => (
            <li key={n} id={`cmd-${n}`} role="option" aria-selected={n === active} onMouseMove={() => setSel(n)} onClick={() => pick(n)}>
              <Icon name={i.icon} /><span className="grow clip">{i.label}</span><span className="muted small">{i.hint}</span>
            </li>
          ))}
          {!items.length && <li className="muted">Nothing matches “{q}”.</li>}
        </ul>
      </div>
    </Dialog>
  );
}

function UserMenu({ onSignOut }: { onSignOut: () => void }) {
  const { user } = useSession();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof globalThis.KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="menu" ref={ref}>
      <button type="button" aria-label="Account" aria-expanded={open} onClick={() => setOpen(!open)}><span className="avatar">{user.displayName.slice(0, 1).toUpperCase()}</span></button>
      {open && (
        <div className="popover">
          <div className="who"><strong>{user.displayName}</strong><div className="muted small">{user.email}</div></div>
          <Link className="navlink" to="/app/settings"><Icon name="settings" />Settings</Link>
          <button type="button" className="navlink" onClick={onSignOut}><Icon name="out" />Sign out</button>
        </div>
      )}
    </div>
  );
}

export function Shell() {
  const { setUser } = useSession();
  const go = useNavigate();
  const { pathname } = useLocation();
  const { run } = useAction();
  const { shown } = useTheme();
  const nav = useSlider<HTMLElement>('.active', pathname);
  const [palette, setPalette] = useState(false);
  const [create, setCreate] = useState(false);
  const [more, setMore] = useState(false);
  const notes = useApi<{ items: NotificationDto[]; unread: number }>('/notifications?limit=1', 20_000);
  const fresh = useApi<{ items: ChangeDto[]; total: number }>('/changes?status=new&limit=1', 20_000);

  useEffect(() => setMore(false), [pathname]);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      } else if (e.key === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey && !(e.target as HTMLElement).closest('input,textarea,select,dialog')) {
        e.preventDefault();
        setCreate(true);
      }
    };
    const onSeen = () => (notes.reload(), fresh.reload());
    window.addEventListener('keydown', onKey);
    window.addEventListener('pulse:seen', onSeen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pulse:seen', onSeen);
    };
  }, [notes.reload, fresh.reload]);

  const unread = notes.data?.unread ?? 0;
  const toReview = fresh.data?.total ?? 0;
  const link = ([label, to, icon]: Item) => (
    <li key={to}>
      <NavLink to={to} end={to === '/app'} className="navlink" viewTransition>
        <Icon name={icon} />{label}
        {to === '/app/changes' && toReview > 0 && <span className="count">{toReview > 99 ? '99+' : toReview}<span className="sr"> to review</span></span>}
      </NavLink>
    </li>
  );
  return (
    <div className="shell">
      <a href="#main" className="skip">Skip to content</a>
      <aside className="side">
        <Link to="/app" className="brand"><img src="/icon.svg" alt="" />PULSE</Link>
        <Button variant="primary" icon="plus" onClick={() => setCreate(true)}>New monitor</Button>
        <nav aria-label="Main" ref={nav}>{NAV.map((group, i) => <ul key={i}>{group.map(link)}</ul>)}</nav>
      </aside>
      <div className="sheet">
        <header className="topbar">
          <Link to="/app" className="brand"><img src="/icon.svg" alt="" />PULSE</Link>
          <Button className="finder" icon="search" aria-label="Search" onClick={() => setPalette(true)}><span>Search monitors and pages</span><span className="kbd">Ctrl K</span></Button>
          <Button variant="ghost" icon={shown === 'dark' ? 'sun' : 'moon'} aria-label={`Use the ${shown === 'dark' ? 'light' : 'dark'} theme`} onClick={() => setTheme(shown === 'dark' ? 'light' : 'dark')} />
          <Link className="btn ghost square dotted" to="/app/notifications" aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}><Icon name="bell" />{unread > 0 && <i />}</Link>
          <UserMenu onSignOut={() => run(async () => { await api('/auth/logout', { method: 'POST' }); setUser(null); go('/'); })} />
        </header>
        <Outlet />
      </div>
      <nav className="tabbar" aria-label="Quick navigation">
        <NavLink to="/app" end viewTransition><Icon name="overview" />Overview</NavLink>
        <NavLink to="/app/changes" viewTransition><Icon name="changes" />Changes{toReview > 0 && <span className="count">{toReview > 99 ? '99+' : toReview}</span>}</NavLink>
        <button type="button" className="add" aria-label="New monitor" onClick={() => setCreate(true)}><Icon name="plus" /></button>
        <NavLink to="/app/monitors" viewTransition><Icon name="monitors" />Monitors</NavLink>
        <button type="button" onClick={() => setMore(true)}><Icon name="more" />More</button>
      </nav>
      {more && <Dialog title="More" onClose={() => setMore(false)}><ul>{PAGES.filter(([, to]) => !['/app', '/app/changes', '/app/monitors'].includes(to)).map(link)}</ul></Dialog>}
      {palette && <Palette onClose={() => setPalette(false)} onCreate={() => setCreate(true)} />}
      {create && <MonitorDialog onClose={() => setCreate(false)} onSaved={(m) => (setCreate(false), go(`/app/monitors/${m.id}`))} />}
    </div>
  );
}
