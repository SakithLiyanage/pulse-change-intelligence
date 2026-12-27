import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { IMPORTANCE_LEVELS, type WebhookDeliveryDto, type WebhookDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { Icon, type IconName } from '../icons';
import { Button, Card, Confirm, Dialog, Empty, Field, Load, Options, Page, Secret, Time, useAction, words } from '../ui';

type Format = WebhookDto['format'];
const FORMATS: Record<Format, { label: string; icon: IconName; hint: string; placeholder: string }> = {
  slack: { label: 'Slack', icon: 'chat', hint: 'In Slack, add an “Incoming Webhook” to a channel and paste its address.', placeholder: 'https://hooks.slack.com/services/…' },
  discord: { label: 'Discord', icon: 'chat', hint: 'In Discord, open channel settings, then Integrations, then Webhooks.', placeholder: 'https://discord.com/api/webhooks/…' },
  json: { label: 'Webhook', icon: 'webhook', hint: 'PULSE sends signed JSON to this address.', placeholder: 'https://example.com/pulse' },
};

function AddDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [f, set] = useState({ format: 'slack' as Format, name: '', url: '', minLevel: 'low' });
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ secret: string | null }>('/webhooks', { method: 'POST', body: { ...f, name: f.name.trim() || FORMATS[f.format].label } });
      onCreated();
      if (r.secret) setSecret(r.secret);
      else onClose();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  };
  if (secret) return <Dialog title="Webhook added" onClose={onClose}><div className="stack"><Secret what="signing secret" value={secret} /><p className="muted">Use it to check the <code>X-Pulse-Signature</code> header, so you know a request came from PULSE.</p><div className="row end"><Button variant="primary" onClick={onClose}>Done</Button></div></div></Dialog>;
  return (
    <Dialog title="Add an integration" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        {error && <div className="banner error" role="alert">{error}</div>}
        <fieldset className="choices"><legend className="sr">Where to send alerts</legend>{(Object.keys(FORMATS) as Format[]).map((k) => <label className="choice" key={k}><input type="radio" name="format" checked={f.format === k} onChange={() => set({ ...f, format: k })} /><Icon name={FORMATS[k].icon} />{FORMATS[k].label}</label>)}</fieldset>
        <Field label="Address" hint={FORMATS[f.format].hint}><input type="url" required value={f.url} placeholder={FORMATS[f.format].placeholder} onChange={(e) => set({ ...f, url: e.target.value })} /></Field>
        <div className="grid2">
          <Field label="Name"><input value={f.name} maxLength={60} placeholder={FORMATS[f.format].label} onChange={(e) => set({ ...f, name: e.target.value })} /></Field>
          <Field label="Send from"><select value={f.minLevel} onChange={(e) => set({ ...f, minLevel: e.target.value })}><Options values={IMPORTANCE_LEVELS} /></select></Field>
        </div>
        <div className="row end"><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" disabled={busy}>Add</Button></div>
      </form>
    </Dialog>
  );
}

const DeliveryState = ({ d }: { d: WebhookDeliveryDto }) => <span className={`pill s-${d.status}`}><i aria-hidden="true" />{d.status === 'sent' ? 'Delivered' : d.status === 'failed' ? 'Failed' : 'Sending'}</span>;

function Log({ hook, onClose }: { hook: WebhookDto; onClose: () => void }) {
  const res = useApi<WebhookDeliveryDto[]>(`/webhooks/${hook.id}/deliveries`, 3000);
  return (
    <Dialog title={`${hook.name} deliveries`} onClose={onClose}>
      <Load res={res}>{(d) => d.length ? <div className="list">{d.map((x) => <div className="item" key={x.id}><div className="grow"><strong>{x.event === 'test' ? 'Test message' : 'Change'}</strong><span className="muted small">{x.error ?? (x.httpStatus ? `HTTP ${x.httpStatus}` : 'Waiting')}{x.attempts > 1 && `, ${x.attempts} attempts`} · <Time iso={x.createdAt} /></span></div><DeliveryState d={x} /></div>)}</div> : <Empty title="Nothing sent yet" />}</Load>
    </Dialog>
  );
}

export function Integrations() {
  const res = useApi<WebhookDto[]>('/webhooks', 10_000);
  const { busy, run } = useAction();
  const [adding, setAdding] = useState(false);
  const [log, setLog] = useState<WebhookDto | null>(null);
  const [deleting, setDeleting] = useState<WebhookDto | null>(null);
  const add = <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add an integration</Button>;
  const patch = (w: WebhookDto, body: object) => run(async () => { await api(`/webhooks/${w.id}`, { method: 'PATCH', body }); res.reload(); });
  return (
    <Page title="Integrations" sub="Send changes to Slack, Discord or your own service." actions={res.data?.length ? add : undefined}>
      <Load res={res}>{(d) => (
        <Card>{d.length ? <div className="list">{d.map((w) => (
          <div className="item" key={w.id} style={{ flexWrap: 'wrap' }}>
            <Icon name={FORMATS[w.format].icon} />
            <div className="grow" style={{ flexBasis: 200 }}><strong>{w.name}</strong><span className="muted small" style={{ overflowWrap: 'anywhere' }}>{w.url} · {words(w.minLevel)} and above{w.lastDelivery && <> · last sent <Time iso={w.lastDelivery.createdAt} /></>}</span></div>
            {w.lastDelivery && <DeliveryState d={w.lastDelivery} />}
            <Button className="sm" disabled={busy} onClick={() => run(async () => { await api(`/webhooks/${w.id}/test`, { method: 'POST' }); setLog(w); res.reload(); })}>Send test</Button>
            <Button className="sm" onClick={() => setLog(w)}>Log</Button>
            <input type="checkbox" className="switch" role="switch" aria-label={`${w.name} is on`} checked={w.enabled} disabled={busy} onChange={(e) => patch(w, { enabled: e.target.checked })} />
            <Button className="sm" variant="ghost" icon="trash" aria-label={`Delete ${w.name}`} onClick={() => setDeleting(w)} />
          </div>
        ))}</div> : <Empty title="Nothing connected yet"><p>Alerts always appear in the dashboard. Add a channel to get them there too.</p>{add}</Empty>}</Card>
      )}</Load>
      <Card title="Other ways to connect">
        <div className="list">
          <Link className="item" to="/app/developers"><Icon name="monitors" /><div className="grow"><strong>Browser extension</strong><span className="muted small">Pick elements and get browser notifications</span></div><Icon name="arrow" /></Link>
          <Link className="item" to="/app/settings/notifications"><Icon name="bell" /><div className="grow"><strong>Email and summaries</strong><span className="muted small">Alerts, quiet hours, daily or weekly summary</span></div><Icon name="arrow" /></Link>
          <Link className="item" to="/app/developers"><Icon name="developers" /><div className="grow"><strong>REST API</strong><span className="muted small">Create monitors and read changes from your code</span></div><Icon name="arrow" /></Link>
        </div>
      </Card>
      {adding && <AddDialog onClose={() => setAdding(false)} onCreated={res.reload} />}
      {log && <Log hook={log} onClose={() => (setLog(null), res.reload())} />}
      {deleting && <Confirm title="Delete integration" action="Delete integration" body={`Stop sending changes to “${deleting.name}”?`} onClose={() => setDeleting(null)} onConfirm={async () => { await api(`/webhooks/${deleting.id}`, { method: 'DELETE' }); setDeleting(null); res.reload(); }} />}
    </Page>
  );
}
