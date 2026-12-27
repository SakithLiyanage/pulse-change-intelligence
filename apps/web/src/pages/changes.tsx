import { useState, type ReactNode } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { FEEDBACK_VERDICTS, IMPORTANCE_LEVELS, type ChangeDetailDto, type ChangeDto, type ExtractedSummary, type MonitorDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { Gauge } from '../charts';
import { Counted, FilterBar, useFilters } from '../filters';
import { Icon, type IconName } from '../icons';
import { Button, byDay, Card, ChangeRow, Empty, full, headline, LevelPill, Load, Page, plural, Quote, Segmented, Time, useAction, words } from '../ui';

const CATEGORIES = ['deadline_change', 'price_change', 'availability_change', 'status_change', 'schedule_change', 'document_update', 'policy_update', 'addition', 'removal', 'modification', 'structural_change'];
const seen = () => window.dispatchEvent(new Event('pulse:seen'));

export function Changes() {
  const f = useFilters('q', 'status', 'level', 'category', 'monitorId', 'days');
  const [limit, setLimit] = useState(50);
  const query = new URLSearchParams(f.params);
  query.set('limit', String(limit));
  const res = useApi<{ items: ChangeDto[]; total: number; counts: Record<string, number> }>(`/changes?${query}`, 15_000, true);
  const monitors = useApi<{ items: MonitorDto[] }>('/monitors?limit=200&sort=name').data?.items ?? [];
  const counts = res.data?.counts;
  const all = counts && Object.values(counts).reduce((a, b) => a + b, 0);
  const status = f.get('status');
  const tab = (v: string, label: string): [string, ReactNode] => [v, <Counted key={v} label={label} n={counts && (v ? (counts[v] ?? 0) : all)} />];
  const row = (c: ChangeDto) => <ChangeRow key={c.id} c={c} leaves={status === 'new'} onReviewed={() => (res.reload(), seen())} />;
  return (
    <Page title="Changes">
      <FilterBar
        filters={f}
        tabs={<Segmented label="Review state" value={status} onChange={(v) => f.set('status', v)} options={[tab('', 'All'), tab('new', 'To review'), tab('important', 'Important'), tab('resolved', 'Resolved'), tab('not_important', 'Dismissed'), tab('false_positive', 'False positives')]} />}
        search="Search changes"
        defs={[
          { key: 'level', name: 'Importance', any: 'Any importance', options: IMPORTANCE_LEVELS.slice(1).map((v) => [v, v === 'critical' ? 'Critical only' : `${words(v)} and above`]) },
          { key: 'category', name: 'Kind', any: 'Any kind', options: CATEGORIES.map((v) => [v, words(v)]) },
          ...(monitors.length > 1 || f.get('monitorId') ? [{ key: 'monitorId', name: 'Monitor', any: 'Any monitor', options: monitors.map((m): [string, string] => [m.id, m.name]) }] : []),
          { key: 'days', name: 'Found', any: 'Any time', options: [['1', 'Last 24 hours'], ['7', 'Last 7 days'], ['30', 'Last 30 days']] },
        ]}
        sort={[['recent', 'Newest first'], ['importance', 'Most important first']]}
        found={res.data ? plural(res.data.total, 'change') : undefined}
      />
      <Load res={res}>{(d) => d.items.length ? (
        <div className={`results ${res.stale ? 'stale' : ''}`} aria-busy={res.stale}>
          {f.get('sort') === 'importance' ? <div className="changes">{d.items.map(row)}</div> : byDay(d.items, (c) => c.detectedAt).map(([day, items]) => (
            <section className="day" key={day}>
              <div className="section-head"><h2>{day}</h2></div>
              <div className="changes">{items.map(row)}</div>
            </section>
          ))}
          {d.total > d.items.length && limit < 200 && <div className="row"><Button onClick={() => setLimit(200)}>Show more</Button></div>}
        </div>
      ) : (
        <Card>{status === 'new' && all !== undefined && !['q', 'level', 'category', 'monitorId', 'days'].some(f.get)
          ? <Empty title="Everything is reviewed" />
          : f.active
            ? <Empty title="No changes match these filters"><Button onClick={f.clear}>Clear filters</Button></Empty>
            : <Empty title="No changes detected yet"><p>Changes appear here when a page means something different from the last time PULSE read it.</p></Empty>}</Card>
      )}</Load>
    </Page>
  );
}

const VERDICTS: Record<string, { label: string; icon: IconName }> = {
  important: { label: 'Important', icon: 'flag' },
  not_important: { label: 'Not important', icon: 'mute' },
  resolved: { label: 'Resolved', icon: 'check' },
  false_positive: { label: 'False positive', icon: 'close' },
};

function Extracted({ title, x }: { title: string; x: ExtractedSummary | null }) {
  const rows = x ? ([['Prices', x.prices.map((p) => p.raw)], ['Dates', x.dates.map((d) => d.raw)], ['States', x.states]] as Array<[string, string[]]>).filter(([, v]) => v.length) : [];
  return <div><h3>{title}</h3>{rows.length ? <dl>{rows.map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd>{v.join(', ')}</dd></div>)}</dl> : <span className="muted">None found</span>}</div>;
}

const Side = ({ label, at, text, from, kind }: { from?: string | null; label: string; at: string | null; text: string | null; kind: 'old' | 'new' }) => (
  <div>
    <div className="row between"><h3>{label}</h3><span className="muted small"><Time iso={at} /></span></div>
    <Quote text={text} from={from} kind={kind} empty="Not on the page" />
  </div>
);

export function ChangeDetail() {
  const title = (useLocation().state as { title?: string } | null)?.title;
  const { id = '' } = useParams();
  const { busy, run } = useAction();
  const res = useApi<ChangeDetailDto>(`/changes/${id}`);
  const queue = useApi<{ items: ChangeDto[] }>('/changes?status=new&limit=2');
  const back: [string, string] = ['Changes', '/app/changes'];
  if (!res.data) return <Page title={title ?? 'Change'} back={back}><Load res={res}>{() => null}</Load></Page>;
  const c = res.data;
  const e = c.explanation;
  const next = queue.data?.items.find((x) => x.id !== id);
  const review = (v: string) => run(async () => {
    await api(`/changes/${id}/feedback`, { method: 'POST', body: { verdict: v } });
    res.reload();
    queue.reload();
    seen();
  }, `Marked as ${VERDICTS[v]!.label.toLowerCase()}`);
  return (
    <Page
      title={headline(c)}
      back={back}
      sub={<span className="row"><LevelPill level={c.importanceLevel} /><span><Link className="link" to={`/app/monitors/${c.monitorId}`}>{c.monitorName}</Link>, found {full(c.detectedAt)}</span></span>}
      actions={<>
        <a className="btn" href={c.monitorUrl} target="_blank" rel="noreferrer noopener"><Icon name="external" />Open page</a>
        {next && <Link className="btn" to={`/app/changes/${next.id}`}>Next to review<Icon name="arrow" /></Link>}
      </>}
    >
      <Card>
        <div className="compare" key={c.id}>
          <Side label="Before" at={c.previousCapturedAt} text={c.before} kind="old" />
          <span className="beam"><Icon name="arrow" /></span>
          <Side label="After" at={c.currentCapturedAt} text={c.after} from={c.before} kind="new" />
        </div>
      </Card>
      <div className="cols">
        <div className="stack">
          {e && (
            <Card title="What this means" action={e.generator === 'ai' ? <span className="muted small">Written by AI ({e.model})</span> : undefined}>
              <div className="stack">
                <div className="stack tight"><h3>Seen on the page</h3><ul className="facts">{e.facts.map((f, i) => <li key={i}>{f}</li>)}</ul></div>
                {e.inferences.length > 0 && <div className="stack tight"><h3>Possible meaning</h3><ul className="facts muted">{e.inferences.map((f, i) => <li key={i}>{f}</li>)}</ul></div>}
                {e.suggestedAction && <div className="stack tight"><h3>Suggested next step</h3><p>{e.suggestedAction}</p></div>}
              </div>
            </Card>
          )}
          {c.textDiff.length > 0 && <Card title="Full text comparison"><div className="diff" tabIndex={0} aria-label="Text differences">{c.textDiff.map((s, i) => (s.op === 'insert' ? <ins key={i} style={{ animationDelay: `${Math.min(i * 45, 900)}ms` }}>{s.text}</ins> : s.op === 'delete' ? <del key={i} style={{ animationDelay: `${Math.min(i * 45, 900)}ms` }}>{s.text}</del> : <span key={i}>{s.text}</span>))}</div></Card>}
          <Card title="Values on the page"><div className="compare plain"><Extracted title="Before" x={c.extracted.previous} /><Extracted title="After" x={c.extracted.current} /></div></Card>
        </div>
        <div className="stack">
          <Card title="Your review">
            <div className="stack tight">
              {FEEDBACK_VERDICTS.map((v) => <Button key={v} icon={VERDICTS[v]!.icon} style={{ justifyContent: 'flex-start' }} className={c.status === v ? 'on' : ''} aria-pressed={c.status === v} disabled={busy} onClick={() => review(v)}>{VERDICTS[v]!.label}</Button>)}
              <p className="muted small">Repeated answers raise or lower the importance of similar changes on this monitor.</p>
            </div>
          </Card>
          <Card title="Why it is rated this way">
            <div className="stack">
              <Gauge score={c.importanceScore} level={c.importanceLevel} />
              <dl><dt>Kind</dt><dd>{words(c.category)}</dd><dt>Confidence</dt><dd className="num">{Math.round(c.confidence * 100)}%</dd></dl>
              <details><summary>Scoring factors</summary><ul className="facts">{c.importanceFactors.map((f, i) => <li key={i}>{f}</li>)}</ul></details>
            </div>
          </Card>
        </div>
      </div>
    </Page>
  );
}
