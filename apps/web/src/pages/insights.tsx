import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { DigestDto, InsightsDto, SuggestionDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { Bars } from '../charts';
import { Button, Card, Dialog, Empty, full, LevelPill, Load, Page, plural, Segmented, Time, useAction, words } from '../ui';
import { Figure } from './overview';

function DigestDialog({ d, onClose }: { d: DigestDto; onClose: () => void }) {
  const { totals, items, failing, ai } = d.content;
  return (
    <Dialog title="Summary" onClose={onClose}>
      <div className="stack">
        <p className="muted">{full(d.periodStart)} to {full(d.periodEnd)}</p>
        {ai && <div className="banner note"><p>{ai.summary}</p><p className="muted small">Written by AI ({ai.model}) from the changes below.</p></div>}
        <p>{plural(totals.changes, 'change')}, {totals.important} high or critical. {plural(totals.checks, 'check')} ran{totals.failedChecks ? `, ${totals.failedChecks} failed` : ''}.</p>
        {items.length > 0 && <div className="list">{items.map((i) => <Link className="item" key={i.changeId} to={`/app/changes/${i.changeId}`}><div className="grow"><strong>{i.summary}</strong><span className="muted small">{i.monitorName}</span></div><LevelPill level={i.level} /></Link>)}</div>}
        {failing.length > 0 && <div className="stack tight"><h3>Needs attention</h3><div className="list">{failing.map((f) => <Link className="item" key={f.monitorId} to={`/app/monitors/${f.monitorId}`}><div className="grow"><strong>{f.name}</strong><span className="muted small">{f.error}</span></div></Link>)}</div></div>}
      </div>
    </Dialog>
  );
}

export function Insights() {
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const res = useApi<InsightsDto>(`/insights?days=${days}`);
  const digests = useApi<DigestDto[]>('/insights/digests');
  const [open, setOpen] = useState<DigestDto | null>(null);
  const { busy, run } = useAction();
  const summarize = (d: 1 | 7) => run(async () => {
    const { id } = await api<{ id: string }>('/insights/digests', { method: 'POST', body: { days: d } });
    const all = await api<DigestDto[]>('/insights/digests');
    digests.reload();
    setOpen(all.find((x) => x.id === id) ?? null);
  });
  const apply = (s: SuggestionDto) => run(async () => {
    await api(`/monitors/${s.monitorId}`, { method: 'PATCH', body: s.patch });
    res.reload();
  }, 'Applied');
  return (
    <Page title="Insights" actions={<Segmented label="Period" value={days} onChange={setDays} options={[['7', '7 days'], ['30', '30 days'], ['90', '90 days']]} />}>
      <Load res={res}>{(i) => {
        const total = i.categories.reduce((n, c) => n + c.count, 0);
        const important = i.levels.filter((l) => l.level === 'high' || l.level === 'critical').reduce((n, l) => n + l.count, 0);
        return (
          <>
            <div className="figures">
              <Figure label="Changes" value={total} note={`${important} high or critical`} />
              <Figure label="Checks that worked" value={i.reliability.checks ? `${Math.floor((i.reliability.succeeded / i.reliability.checks) * 100)}%` : 'None'} note={`${i.reliability.succeeded} of ${i.reliability.checks}`} />
              <Figure label="Average check" value={i.reliability.avgDurationMs === null ? 'None' : i.reliability.avgDurationMs < 1000 ? `${i.reliability.avgDurationMs} ms` : `${(i.reliability.avgDurationMs / 1000).toFixed(1)} s`} />
              <Figure label="Reviewed" value={i.reviewed.total} note={`${i.reviewed.useful} useful, ${i.reviewed.dismissed} dismissed`} />
            </div>
            <div className="cols">
              <div className="stack">
                {total > 0 ? (
                  <>
                    <Card title="What changed"><Bars label="Changes by kind" rows={i.categories.map((c) => ({ key: c.category, label: words(c.category), value: c.count }))} /></Card>
                    <Card title="Busiest monitors"><Bars label="Changes by monitor" rows={i.busiest.map((b) => ({ key: b.monitorId, label: <Link className="link" to={`/app/monitors/${b.monitorId}`}>{b.name}</Link>, value: b.changes }))} /></Card>
                  </>
                ) : <Card><Empty title={`No changes in the last ${days} days`}><p>Charts appear once your monitors find something.</p></Empty></Card>}
              </div>
              <div className="stack">
                <Card title="Suggestions">
                  {i.suggestions.length ? <div className="list">{i.suggestions.map((s) => (
                    <div className="item" key={s.monitorId}>
                      <div className="grow"><Link to={`/app/monitors/${s.monitorId}`}><strong>{s.monitorName}</strong></Link><span className="muted small">{s.reason}</span></div>
                      {s.patch ? <Button className="sm" disabled={busy} onClick={() => apply(s)}>{s.action}</Button> : <Link className="btn sm" to={`/app/monitors/${s.monitorId}`}>{s.action}</Link>}
                    </div>
                  ))}</div> : <span className="muted">Your monitors look well tuned.</span>}
                </Card>
                <Card title="AI">
                  {i.ai.configured
                    ? <dl><dt>Model</dt><dd>{i.ai.model}</dd><dt>Used today</dt><dd className="num">{i.ai.usedToday} of {i.ai.dailyLimit}</dd></dl>
                    : <p className="muted">No AI provider is set up on this server. Explanations and summaries are built from rules instead.</p>}
                </Card>
              </div>
            </div>
          </>
        );
      }}</Load>
      <Card title="Summaries" action={<Link className="link" to="/app/settings/notifications">Schedule</Link>}>
        <div className="stack">
          <div className="row"><Button disabled={busy} onClick={() => summarize(1)}>Summarize today</Button><Button disabled={busy} onClick={() => summarize(7)}>Summarize this week</Button></div>
          <Load res={digests}>{(d) => d.length ? <div className="list">{d.map((x) => (
            <div className="item" key={x.id}>
              <div className="grow"><strong>{plural(x.content.totals.changes, 'change')}, {plural(x.content.totals.checks, 'check')}</strong><span className="muted small">{x.scheduled ? 'Scheduled' : 'Created by you'} <Time iso={x.periodEnd} />{x.emailStatus !== 'skipped' && `, email ${x.emailStatus}`}</span></div>
              <Button className="sm" onClick={() => setOpen(x)}>Read</Button>
            </div>
          ))}</div> : <span className="muted">No summaries yet.</span>}</Load>
        </div>
      </Card>
      {open && <DigestDialog d={open} onClose={() => setOpen(null)} />}
    </Page>
  );
}
