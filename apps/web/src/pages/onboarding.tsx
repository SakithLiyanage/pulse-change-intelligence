import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { MonitorDto } from '@pulse/shared';
import { api } from '../api';
import { Icon, type IconName } from '../icons';
import { Button, useAction, useSession } from '../ui';
import { ConnectExtension } from './developers';
import { MonitorDialog, TYPE_INFO } from './monitors';

export function Onboarding() {
  const { user, setUser } = useSession();
  const go = useNavigate();
  const { busy, run } = useAction();
  const [step, setStep] = useState(0);
  const [interests, setInterests] = useState<string[]>(user.interests);
  const [creating, setCreating] = useState(false);
  const [monitor, setMonitor] = useState<MonitorDto | null>(null);
  const save = (completed: boolean) => api('/settings/onboarding', { method: 'PATCH', body: { interests, completed } });
  const finish = () => run(async () => {
    await save(true);
    setUser({ ...user, interests, onboardingCompleted: true });
    go(monitor ? `/app/monitors/${monitor.id}` : '/app');
  });
  const steps = [
    {
      title: 'Connect the browser extension',
      sub: 'It lets you click the exact part of a page to watch. You can skip this and add pages by address instead.',
      body: <ConnectExtension />,
    },
    {
      title: 'What do you want to keep an eye on?',
      sub: 'Pick any that apply. This sets the default for new monitors.',
      body: (
        <div className="choices">
          {Object.entries(TYPE_INFO).map(([k, t]) => (
            <button key={k} type="button" className={`choice ${interests.includes(k) ? 'on' : ''}`} aria-pressed={interests.includes(k)} onClick={() => setInterests((x) => (x.includes(k) ? x.filter((i) => i !== k) : [...x, k]))}>
              <Icon name={k as IconName} />{t.label}<small>{t.hint}</small>
            </button>
          ))}
        </div>
      ),
    },
    {
      title: 'Create your first monitor',
      sub: monitor ? undefined : 'Paste the address of a page that matters to you.',
      body: monitor
        ? <div className="banner note"><strong>{monitor.name}</strong> is set up. PULSE is reading {monitor.host} for the first time now.</div>
        : <div><Button variant="primary" className="lg" icon="plus" onClick={() => setCreating(true)}>Add a page</Button></div>,
    },
  ];
  const last = step === steps.length - 1;
  const s = steps[step]!;
  return (
    <main className="page" style={{ maxWidth: 740 }}>
      <span className="brand" style={{ padding: 0 }}><img src="/icon.svg" alt="" />PULSE</span>
      <div className="steps" role="progressbar" aria-label="Setup progress" aria-valuemin={1} aria-valuemax={steps.length} aria-valuenow={step + 1}>{steps.map((_, i) => <i key={i} className={i <= step ? 'on' : ''} />)}</div>
      <div className="stack tight" key={step}><h1>{s.title}</h1>{s.sub && <p className="muted">{s.sub}</p>}</div>
      <div className="stack" key={`body${step}`}>{s.body}</div>
      <div className="row between">
        <Button variant="ghost" disabled={busy} onClick={finish}>Skip setup</Button>
        <div className="row">
          {step > 0 && <Button onClick={() => setStep(step - 1)}>Back</Button>}
          <Button variant={last && !monitor ? 'default' : 'primary'} disabled={busy} onClick={() => (last ? finish() : run(async () => { if (step === 1) await save(false); setStep(step + 1); }))}>{last ? 'Go to dashboard' : 'Continue'}</Button>
        </div>
      </div>
      {creating && <MonitorDialog initialType={interests[0]} onClose={() => setCreating(false)} onSaved={(m) => (setMonitor(m), setCreating(false))} />}
    </main>
  );
}
