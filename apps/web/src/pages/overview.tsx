import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ChangeDto, MonitorDto, OverviewDto } from '@pulse/shared';
import { useApi } from '../api';
import { ChangesChart } from '../charts';
import { Icon } from '../icons';
import { Odometer } from '../motion';
import { ActivityList, Button, Card, ChangeRow, Empty, Load, Page, plural, PulseStrip, StatusPill } from '../ui';
import { Vitals } from '../vitals';
import { MonitorDialog } from './monitors';

export const Figure = ({ label, value, note }: { label: string; value: number | string; note?: string }) => <div><span>{label}</span><b><Odometer value={value} /></b>{note && <small>{note}</small>}</div>;

export function Overview() {
  const res = useApi<OverviewDto>('/overview', 15_000);
  const latest = useApi<{ items: ChangeDto[]; total: number }>('/changes?status=new&sort=importance&limit=5', 15_000);
  const watched = useApi<{ items: MonitorDto[] }>('/monitors?limit=6&sort=last_changed', 15_000);
  const [creating, setCreating] = useState(false);
  const reviewed = () => (latest.reload(), res.reload(), window.dispatchEvent(new Event('pulse:seen')));
  const total = latest.data?.total;
  const title = total ? `${plural(total, 'change')} to review` : 'Overview';
  return (
    <Page title={title} sub={res.data?.totalMonitors ? `Watching ${plural(res.data.activeMonitors, 'page')}. ${plural(res.data.checks.last24h, 'check')} in the last 24 hours.` : undefined}>
      <Load res={res}>{(o) => o.totalMonitors === 0 ? (
        <Card>
          <Empty title="Pick something to watch">
            <p>Add a page by address, or connect the browser extension to choose one element on a page.</p>
            <div className="row"><Button variant="primary" icon="plus" onClick={() => setCreating(true)}>Add a page</Button><Link className="btn" to="/app/developers">Connect the extension</Link></div>
          </Empty>
        </Card>
      ) : (<>
        {watched.data && watched.data.items.length > 0 && <Vitals monitors={watched.data.items} />}
        <div className="cols">
          <div className="stack">
            <Load res={latest}>{(l) => l.items.length ? (
              <>
                <div className="changes">{l.items.map((c) => <ChangeRow key={c.id} c={c} leaves onReviewed={reviewed} />)}</div>
                {l.total > l.items.length && <Link className="link" to="/app/changes?status=new">Show all {l.total}</Link>}
              </>
            ) : (
              <div className="card row"><Icon name="check" /><span className="grow">You are up to date. New changes appear here.</span><Link className="link" to="/app/changes">Past changes</Link></div>
            )}</Load>
            <div className="figures">
              <Figure label="Changes, 7 days" value={o.changes.last7d} note={`${o.changes.total} in total`} />
              <Figure label="High or critical" value={o.changes.important} note={`${o.changes.critical} critical`} />
              <Figure label="Successful checks" value={o.checks.succeeded} note={`${o.checks.failed} failed`} />
              <Figure label="Need attention" value={o.health.erroring + o.health.authRequired} note={`${o.health.healthy} healthy, ${o.health.paused} paused`} />
            </div>
            <Card title="Changes per day"><ChangesChart data={o.changesPerDay} /></Card>
          </div>
          <div className="stack">
            {o.upcomingDeadlines.length > 0 && (
              <Card title="Upcoming deadlines">
                <div className="list">{o.upcomingDeadlines.map((d, i) => (
                  <Link key={i} className="item" to={`/app/monitors/${d.monitorId}`}>
                    <div className="grow"><strong>{d.monitorName}</strong><span className="muted small">{new Date(`${d.date}T00:00:00Z`).toLocaleDateString('en', { dateStyle: 'medium', timeZone: 'UTC' })}</span></div>
                    <span className="nowrap num">{d.daysRemaining === 0 ? 'Today' : plural(d.daysRemaining, 'day')}</span>
                  </Link>
                ))}</div>
              </Card>
            )}
            <Card title="Monitors" action={<Link className="link" to="/app/monitors">All monitors</Link>}>
              <Load res={watched}>{(w) => (
                <div className="list">{w.items.map((m) => (
                  <Link key={m.id} className="item" to={`/app/monitors/${m.id}`} state={{ title: m.name }} viewTransition>
                    <div className="grow stack tight"><div className="row between" style={{ flexWrap: 'nowrap' }}><strong className="clip">{m.name}</strong><StatusPill status={m.status} /></div><PulseStrip checks={m.recentChecks} /></div>
                  </Link>
                ))}</div>
              )}</Load>
            </Card>
            <Card title="Recent activity" action={<Link className="link" to="/app/timeline">Timeline</Link>}><ActivityList items={o.recentActivity.slice(0, 6)} /></Card>
          </div>
        </div>
      </>)}</Load>
      {creating && <MonitorDialog onClose={() => setCreating(false)} onSaved={() => (setCreating(false), res.reload(), watched.reload())} />}
    </Page>
  );
}
