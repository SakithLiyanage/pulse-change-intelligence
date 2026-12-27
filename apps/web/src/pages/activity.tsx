import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { IMPORTANCE_LEVELS, type ActivityDto, type MonitorDto, type NotificationDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { Counted, FilterBar, useFilters } from '../filters';
import { ActivityList, Button, byDay, Card, Empty, LevelPill, Load, Page, Segmented, Time, useAction, words } from '../ui';

type Activity = { items: ActivityDto[]; nextCursor: string | null };

export function Timeline() {
  const f = useFilters('q', 'kind', 'monitorId');
  const kind = f.get('kind');
  const query = new URLSearchParams(f.params).toString();
  const monitors = useApi<{ items: MonitorDto[] }>('/monitors?limit=200&sort=name').data?.items ?? [];
  const [older, setOlder] = useState<{ query: string; items: ActivityDto[]; next: string | null } | null>(null);
  const { busy, run } = useAction();
  const res = useApi<Activity>(`/activity?${query}`, 15_000, true);
  const extra = older?.query === query ? older : null;
  const more = (before: string) => run(async () => {
    const r = await api<Activity>(`/activity?${query}&before=${encodeURIComponent(before)}`);
    setOlder({ query, items: [...(extra?.items ?? []), ...r.items], next: r.nextCursor });
  });
  return (
    <Page title="Timeline">
      <FilterBar
        filters={f}
        tabs={<Segmented label="Filter activity" value={kind} onChange={(v) => f.set('kind', v)} options={[['', 'Everything'], ['change.', 'Changes'], ['check.', 'Checks'], ['check.failed', 'Failed checks'], ['monitor.', 'Edits'], ['notification.', 'Alerts']]} />}
        search="Search activity"
        defs={monitors.length > 1 || f.get('monitorId') ? [{ key: 'monitorId', name: 'Monitor', any: 'Any monitor', options: monitors.map((m) => [m.id, m.name]) }] : []}
      />
      <Load res={res}>{(d) => {
        const seen = new Set(d.items.map((i) => i.id));
        const items = [...d.items, ...(extra?.items.filter((i) => !seen.has(i.id)) ?? [])];
        const next = extra ? extra.next : d.nextCursor;
        return items.length ? (
          <div className={`results ${res.stale ? 'stale' : ''}`} aria-busy={res.stale}>
            {byDay(items, (a) => a.createdAt).map(([day, group]) => <Card key={day} title={day}><ActivityList items={group} /></Card>)}
            {next && <div className="row"><Button disabled={busy} onClick={() => more(next)}>Show older</Button></div>}
          </div>
        ) : <Card>{f.active ? <Empty title="No activity matches these filters"><Button onClick={f.clear}>Clear filters</Button></Empty> : <Empty title="Nothing here yet" />}</Card>;
      }}</Load>
    </Page>
  );
}

const CHANNEL: Record<string, string> = { in_app: 'Dashboard', browser: 'Browser', email: 'Email' };
const STATE: Record<string, string> = { sent: 'delivered', pending: 'waiting', failed: 'failed' };

export function Notifications() {
  const f = useFilters('unread', 'level');
  const go = useNavigate();
  const { busy, run } = useAction();
  const res = useApi<{ items: NotificationDto[]; unread: number }>(`/notifications?limit=100&${new URLSearchParams(f.params)}`, 15_000, true);
  const changed = () => (res.reload(), window.dispatchEvent(new Event('pulse:seen')));
  const open = (n: NotificationDto) => run(async () => {
    if (!n.readAt) await api(`/notifications/${n.id}/read`, { method: 'POST' });
    changed();
    if (n.changeId) go(`/app/changes/${n.changeId}`);
  });
  return (
    <Page title="Notifications" actions={<><Button disabled={busy || !res.data?.unread} onClick={() => run(async () => { await api('/notifications/read-all', { method: 'POST' }); changed(); })}>Mark all as read</Button><Link className="btn" to="/app/settings/notifications">Preferences</Link></>}>
      <FilterBar
        filters={f}
        tabs={<Segmented label="Show" value={f.get('unread')} onChange={(v) => f.set('unread', v)} options={[['', 'All'], ['true', <Counted key="u" label="Unread" n={res.data?.unread} />]]} />}
        defs={[{ key: 'level', name: 'Importance', any: 'Any importance', options: IMPORTANCE_LEVELS.slice(1).map((v) => [v, v === 'critical' ? 'Critical only' : `${words(v)} and above`]) }]}
      />
      <Load res={res}>{(d) => d.items.length ? (
        <div className={`changes ${res.stale ? 'stale' : ''}`} aria-busy={res.stale}>{d.items.map((n) => (
          <article key={n.id} className={`change ${n.readAt ? 'done' : ''}`}>
            <LevelPill level={n.importanceLevel} />
            <div className="body">
              <a href={n.changeId ? `/app/changes/${n.changeId}` : '#'} onClick={(e) => { e.preventDefault(); void open(n); }}>{n.body}</a>
              <span className="muted small">{n.deliveries.filter((x) => x.status !== 'skipped').map((x) => `${CHANNEL[x.channel]}: ${STATE[x.status] ?? x.status}`).join(', ')}</span>
            </div>
            <div className="side-info"><span className="muted small nowrap"><Time iso={n.createdAt} /></span>{!n.readAt && <span className="pill s-changed"><i aria-hidden="true" />Unread</span>}</div>
          </article>
        ))}</div>
      ) : <Card>{f.active ? <Empty title={f.get('unread') && !f.get('level') ? 'Nothing unread' : 'No alerts match these filters'}><Button onClick={f.clear}>Show all alerts</Button></Empty> : <Empty title="No alerts yet"><p>You are alerted when a change reaches the importance level set for its monitor.</p></Empty>}</Card>}</Load>
    </Page>
  );
}
