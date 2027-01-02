import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { explainChange, PulseEngine, type CompareResult, type MonitorType } from '@pulse/change-engine';
import { Field } from '../field';
import { Icon } from '../icons';
import { Signal } from '../signal';
import { Story } from '../story';
import { Delta, LevelPill, Segmented } from '../ui';

const BEAT = 'M0 26H372l9-6 9 6h14l10-23 15 41 10-18H600';
const engine = new PulseEngine();
type Preset = 'deadline' | 'price' | 'noise';
const PRESETS: Record<Preset, { label: string; type: MonitorType; before: string; after: string }> = {
  deadline: {
    label: 'Deadline',
    type: 'deadline',
    before: 'Graduate admissions\nApplications close on January 20.\nContact the office with questions.',
    after: 'Graduate admissions\nFinal application deadline: January 15.\nContact the office with questions.',
  },
  price: {
    label: 'Price',
    type: 'price',
    before: 'Trail running shoes\nPrice: $129.00\nIn stock',
    after: 'Trail running shoes\nPrice: $94.50\nIn stock',
  },
  noise: {
    label: 'Just noise',
    type: 'general',
    before: 'Library opening hours\nThe library opens at 9:00 on weekdays.\nUpdated 5 minutes ago',
    after: 'Library opening hours\nThe library opens at 9:00 on weekdays.\nUpdated 2 hours ago',
  },
};
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const toHtml = (text: string) => `<main>${text.split('\n').filter((l) => l.trim()).map((l) => `<p>${escape(l)}</p>`).join('')}</main>`;

/** The same engine the server runs, comparing whatever the visitor types. Nothing leaves the browser. */
function Demo() {
  const [preset, setPreset] = useState<Preset>('deadline');
  const [before, setBefore] = useState(PRESETS.deadline.before);
  const [after, setAfter] = useState(PRESETS.deadline.after);
  const [result, setResult] = useState<CompareResult | null>(null);
  const choose = (p: Preset) => {
    setPreset(p);
    setBefore(PRESETS[p].before);
    setAfter(PRESETS[p].after);
  };
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      engine
        .compare({ previous: { html: toHtml(before) }, current: { html: toHtml(after) }, context: { type: PRESETS[preset].type } })
        .then((r) => live && setResult(r), () => live && setResult(null));
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [before, after, preset]);
  const hits = result?.changes.slice(0, 3) ?? [];
  return (
    <section className="demo" aria-label="Try the comparison engine">
      <div className="demo-head">
        <h2>Edit either version. The engine runs in your browser.</h2>
        <Segmented label="Example" value={preset} options={(Object.keys(PRESETS) as Preset[]).map((p) => [p, PRESETS[p].label])} onChange={choose} />
      </div>
      <div className="demo-panes">
        <i className="scan" key={preset} aria-hidden="true" />
        <label>The page yesterday<textarea value={before} maxLength={2000} spellCheck={false} onChange={(e) => setBefore(e.target.value)} /></label>
        <label>The page today<textarea value={after} maxLength={2000} spellCheck={false} onChange={(e) => setAfter(e.target.value)} /></label>
      </div>
      <div className="demo-out" aria-live="polite">
        {result && (
          <svg key={`${hits.length > 0}${preset}`} className={`trace ${hits.length ? '' : 'flat'}`} viewBox="0 0 600 46" preserveAspectRatio="none" aria-hidden="true">
            <path d={hits.length ? BEAT : 'M0 26H600'} />
            {hits.length > 0 && <path d={BEAT} pathLength="1" className="run" />}
          </svg>
        )}
        {hits.map((c, i) => (
          <div className="hit" key={i}>
            <LevelPill level={c.importance.level} />
            <strong>{explainChange(c).summary}</strong>
            <Delta before={c.before} after={c.after} />
          </div>
        ))}
        {result && !hits.length && (
          <div className="hit">
            <strong>Nothing worth telling you about.</strong>
            <span className="muted">{before === after ? 'Both versions are the same.' : 'The text differs, but the meaning does not. You would not get an alert.'}</span>
          </div>
        )}
      </div>
    </section>
  );
}

export default function Landing({ signedIn }: { signedIn: boolean }) {
  useEffect(() => {
    document.title = 'PULSE: know what changed, understand why it matters';
  }, []);
  const cta = <Link className="btn primary lg" to={signedIn ? '/app' : '/register'}>{signedIn ? 'Open dashboard' : 'Start monitoring'}<Icon name="arrow" /></Link>;
  return (
    <div className="landing">
      <header>
        <span className="brand"><img src="/icon.svg" alt="" />PULSE</span>
        <div className="row">
          {signedIn ? <Link className="btn" to="/app">Open dashboard</Link> : <><Link className="btn ghost" to="/login">Sign in</Link><Link className="btn" to="/register">Create account</Link></>}
        </div>
      </header>
      <main>
        <div className="hero">
          <Field horizon={0.5} labels />
          <h1>
            <span className="sr">Know what changed. Understand why it matters.</span>
            <span aria-hidden="true" className="line"><i><b>Know</b></i> <i><b>what</b></i> <i className="swap"><b>stayed.</b><b>changed.</b></i></span>
            <span aria-hidden="true" className="line">{['Understand', 'why', 'it', 'matters.'].map((w, i) => <Fragment key={w}>{i > 0 && ' '}<i><b style={{ animationDelay: `${0.24 + i * 0.07}s` }}>{w}</b></i></Fragment>)}</span>
          </h1>
          <p>Point PULSE at a price, a deadline, a job list or a paragraph of documentation. It rereads the page on your schedule and speaks up only when the meaning changes.</p>
          <div>{cta}</div>
        </div>
        <div className="demo-stage"><Demo /></div>
        <Story />
        <Signal />
        <section className="closing">
          <Field horizon={0.42} />
          <h2>Stop refreshing the page.</h2>
          <div>{cta}</div>
        </section>
      </main>
      <footer><a className="link" href="/privacy">Privacy policy</a></footer>
    </div>
  );
}
