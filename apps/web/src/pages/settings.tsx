import { useState } from 'react';
import { NavLink, useNavigate, useParams } from 'react-router-dom';
import { IMPORTANCE_LEVELS, type NotificationPreferencesDto, type SessionDto, type UserDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { Icon, type IconName } from '../icons';
import { setTheme, useTheme } from '../theme';
import { Button, Card, Dialog, Field, Load, Options, Page, Segmented, Time, useAction, useSession } from '../ui';

function VerifyNotice() {
  const { user, caps } = useSession();
  const { busy, run } = useAction();
  if (user.emailVerified || !caps.email) return null;
  return (
    <div className="banner note row">
      <span className="grow">Confirm {user.email} to receive email. We sent you a link.</span>
      <Button className="sm" disabled={busy} onClick={() => run(() => api('/auth/resend-verification', { method: 'POST' }), 'Sent. Check your inbox.')}>Send again</Button>
    </div>
  );
}

function Profile() {
  const { user, setUser } = useSession();
  const [name, setName] = useState(user.displayName);
  const { theme } = useTheme();
  const { busy, run } = useAction();
  return (
    <>
      <VerifyNotice />
      <Card title="Profile">
        <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(async () => setUser((await api<{ user: UserDto }>('/auth/me', { method: 'PATCH', body: { displayName: name } })).user), 'Saved'))}>
          <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoComplete="name" /></Field>
          <Field label="Email"><input value={user.email} readOnly /></Field>
          <div><Button variant="primary" type="submit" disabled={busy || !name.trim() || name === user.displayName}>Save</Button></div>
        </form>
      </Card>
      <Card title="Appearance"><Segmented label="Theme" value={theme} onChange={setTheme} options={[['dark', 'Dark'], ['light', 'Light'], ['system', 'Match my device']]} /></Card>
    </>
  );
}

/** "Chrome on Windows" from a user agent; good enough to recognize your own devices. */
function device(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const find = (pairs: Array<[RegExp, string]>) => pairs.find(([re]) => re.test(ua))?.[1];
  const browser = find([[/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari']]);
  const os = find([[/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/Windows/, 'Windows'], [/Mac OS/, 'macOS'], [/Linux/, 'Linux']]);
  return browser ? `${browser}${os ? ` on ${os}` : ''}` : ua.slice(0, 60);
}

function Security() {
  const sessions = useApi<SessionDto[]>('/auth/sessions');
  const [p, set] = useState({ currentPassword: '', newPassword: '' });
  const { busy, run } = useAction();
  const change = () => run(async () => {
    await api('/auth/change-password', { method: 'POST', body: p });
    set({ currentPassword: '', newPassword: '' });
    sessions.reload();
  }, 'Password changed. Other devices were signed out.');
  return (
    <>
      <Card title="Password">
        <form className="stack" onSubmit={(e) => (e.preventDefault(), void change())}>
          <Field label="Current password"><input type="password" required autoComplete="current-password" value={p.currentPassword} onChange={(e) => set({ ...p, currentPassword: e.target.value })} /></Field>
          <Field label="New password" hint="At least 10 characters. Your other devices are signed out."><input type="password" required minLength={10} autoComplete="new-password" value={p.newPassword} onChange={(e) => set({ ...p, newPassword: e.target.value })} /></Field>
          <div><Button variant="primary" type="submit" disabled={busy}>Change password</Button></div>
        </form>
      </Card>
      <Card title="Signed-in devices">
        <Load res={sessions}>{(d) => <div className="list">{d.map((s) => (
          <div className="item" key={s.id}><div className="grow"><strong>{device(s.userAgent)}</strong><span className="muted small">{s.current ? 'This device' : <>Active <Time iso={s.lastSeenAt} /></>}</span></div>{!s.current && <Button className="sm" disabled={busy} onClick={() => run(async () => { await api(`/auth/sessions/${s.id}`, { method: 'DELETE' }); sessions.reload(); }, 'Signed out')}>Sign out</Button>}</div>
        ))}</div>}</Load>
      </Card>
    </>
  );
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
type HourKey = 'quietStartHour' | 'quietEndHour' | 'digestHour';

function Preferences({ initial }: { initial: NotificationPreferencesDto }) {
  const { caps } = useSession();
  // Until a time zone matters, suggest the one of this device instead of the UTC default.
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const untouched = initial.timezone === 'UTC' && initial.digest === 'off' && initial.quietStartHour === null;
  const [p, set] = useState({ ...initial, timezone: untouched ? here : initial.timezone });
  const { busy, run } = useAction();
  const zones = [...new Set([p.timezone, here, 'UTC', ...Intl.supportedValuesOf('timeZone')])];
  const quiet = p.quietStartHour !== null && p.quietEndHour !== null;
  const box = (k: 'browser' | 'email', label: string, note: string, disabled = false) => <label className="check"><input type="checkbox" checked={p[k] && !disabled} disabled={disabled} onChange={(e) => set({ ...p, [k]: e.target.checked })} /><span>{label}<small>{note}</small></span></label>;
  const hour = (k: HourKey, label: string) => <Field label={label}><select value={p[k] ?? 0} onChange={(e) => set({ ...p, [k]: Number(e.target.value) })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}</select></Field>;
  return (
    <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(() => api('/notifications/preferences', { method: 'PATCH', body: p }), 'Preferences saved'))}>
      <Card title="Alerts">
        <div className="stack">
          {box('browser', 'Browser', 'Needs the PULSE extension.')}
          {box('email', 'Email', caps.email ? 'One message per change.' : 'This server is not set up to send email.', !caps.email)}
          <Field label="Smallest change to alert about" hint="A monitor can set a higher level."><select value={p.minLevel} onChange={(e) => set({ ...p, minLevel: e.target.value as typeof p.minLevel })}><Options values={IMPORTANCE_LEVELS} /></select></Field>
        </div>
      </Card>
      <Card title="Summary">
        <div className="stack">
          <Segmented label="How often" value={p.digest} onChange={(digest) => set({ ...p, digest })} options={[['off', 'Off'], ['daily', 'Every day'], ['weekly', 'Every week']]} />
          {p.digest !== 'off' && <div className="grid2">
            {p.digest === 'weekly' && <Field label="On"><select value={p.digestWeekday} onChange={(e) => set({ ...p, digestWeekday: Number(e.target.value) })}>{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></Field>}
            {hour('digestHour', 'At')}
          </div>}
          <p className="muted small">Summaries appear under Insights{caps.email ? ' and are emailed to you' : ''}.</p>
        </div>
      </Card>
      <Card title="Quiet hours">
        <div className="stack">
          <label className="check"><input type="checkbox" checked={quiet} onChange={(e) => set({ ...p, quietStartHour: e.target.checked ? 22 : null, quietEndHour: e.target.checked ? 7 : null })} /><span>Hold browser and email alerts<small>Critical changes still come through.</small></span></label>
          {quiet && <div className="grid2">{hour('quietStartHour', 'From')}{hour('quietEndHour', 'Until')}</div>}
        </div>
      </Card>
      {(quiet || p.digest !== 'off') && <Card><Field label="Time zone"><select value={p.timezone} onChange={(e) => set({ ...p, timezone: e.target.value })}>{zones.map((z) => <option key={z}>{z}</option>)}</select></Field></Card>}
      <div><Button variant="primary" type="submit" disabled={busy}>Save preferences</Button></div>
    </form>
  );
}

function NotificationSettings() {
  const prefs = useApi<NotificationPreferencesDto>('/notifications/preferences');
  return <><VerifyNotice /><Load res={prefs}>{(p) => <Preferences initial={p} />}</Load></>;
}

function Data() {
  const { setUser } = useSession();
  const go = useNavigate();
  const [deleting, setDeleting] = useState(false);
  const [password, setPassword] = useState('');
  const { busy, run } = useAction();
  return (
    <>
      <Card title="Export"><div className="stack"><p className="muted">Download everything PULSE stores about you as JSON.</p><div><a className="btn" href="/api/v1/settings/export" download>Export data</a></div></div></Card>
      <Card title="Delete account"><div className="stack"><p className="muted">Removes your monitors, snapshots, changes and settings for good.</p><div><Button variant="danger" onClick={() => setDeleting(true)}>Delete account</Button></div></div></Card>
      {deleting && (
        <Dialog title="Delete account" onClose={() => setDeleting(false)}>
          <form className="stack" onSubmit={(e) => (e.preventDefault(), void run(async () => { await api('/settings/delete-account', { method: 'POST', body: { password } }); setUser(null); go('/'); }))}>
            <p>This permanently deletes your monitors, snapshots, changes and settings. It cannot be undone.</p>
            <Field label="Confirm your password"><input type="password" required autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
            <div className="row end"><Button onClick={() => setDeleting(false)}>Cancel</Button><Button variant="danger" type="submit" disabled={busy}>Delete my account</Button></div>
          </form>
        </Dialog>
      )}
    </>
  );
}

const SECTIONS: Record<string, { label: string; icon: IconName; body: () => JSX.Element }> = {
  profile: { label: 'Profile', icon: 'user', body: Profile },
  notifications: { label: 'Notifications', icon: 'bell', body: NotificationSettings },
  security: { label: 'Security', icon: 'lock', body: Security },
  data: { label: 'Your data', icon: 'documentation', body: Data },
};

export function Settings() {
  const { section = 'profile' } = useParams();
  const Body = (SECTIONS[section] ?? SECTIONS.profile!).body;
  return (
    <Page title="Settings">
      <div className="settings">
        <nav aria-label="Settings">{Object.entries(SECTIONS).map(([k, s]) => <NavLink key={k} className={() => `navlink ${k === section ? 'active' : ''}`} aria-current={k === section ? 'page' : undefined} to={`/app/settings/${k}`}><Icon name={s.icon} />{s.label}</NavLink>)}</nav>
        <div className="stack"><Body /></div>
      </div>
    </Page>
  );
}
