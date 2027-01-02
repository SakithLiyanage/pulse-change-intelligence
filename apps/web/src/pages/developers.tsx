import { useState, type FormEvent } from 'react';
import type { ApiKeyDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { Button, Card, Confirm, Dialog, Field, Load, Page, Secret, Time, useAction } from '../ui';

export function ConnectExtension({ onCreated }: { onCreated?: () => void }) {
  const { busy, run } = useAction();
  const [key, setKey] = useState<string | null>(null);
  const create = () => run(async () => {
    setKey((await api<{ key: string }>('/api-keys', { method: 'POST', body: { name: 'Browser extension' } })).key);
    onCreated?.();
  });
  return (
    <Card title="Browser extension">
      <div className="stack">
        <ol className="facts">
          <li>Build it with <code>npm run build</code>, then open <code>chrome://extensions</code> and turn on Developer mode.</li>
          <li>Choose “Load unpacked” and select the <code>apps/extension/dist</code> folder.</li>
          <li>Create a connection key here and paste it into the extension.</li>
        </ol>
        {key ? <Secret what="key" value={key} /> : <div><Button variant="primary" disabled={busy} onClick={create}>Create connection key</Button></div>}
      </div>
    </Card>
  );
}

const SCOPES = [['monitors:read', 'Read monitors and changes'], ['monitors:write', 'Create and edit monitors'], ['notifications:read', 'Read and acknowledge notifications']] as const;
const ENDPOINTS = [
  ['GET /monitors', 'monitors:read', 'List monitors. Filters: q, status, type, collectionId, sort, limit, offset'],
  ['POST /monitors', 'monitors:write', 'Create a monitor'],
  ['GET /monitors/:id', 'monitors:read', 'Read one monitor'],
  ['PATCH, DELETE /monitors/:id', 'monitors:write', 'Edit or delete one monitor'],
  ['POST /monitors/:id/check', 'monitors:write', 'Queue a check now (once per minute)'],
  ['GET /monitors/:id/checks', 'monitors:read', 'Recent check runs'],
  ['GET /changes', 'monitors:read', 'List changes. Filters: q, monitorId, level, category, status, days, sort, limit, offset'],
  ['GET /changes/:id', 'monitors:read', 'One change with diff, values and explanation'],
  ['POST /changes/:id/feedback', 'monitors:write', 'Mark as important, not_important, resolved or false_positive'],
  ['GET /notifications', 'notifications:read', 'List alerts and their delivery state'],
];

const VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

// header: the X-Pulse-Signature value, body: the raw request body
function fromPulse(header, body, secret) {
  const [, t, v1] = /^t=(\\d+),v1=([0-9a-f]{64})$/.exec(header) ?? [];
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(t + "." + body).digest();
  return timingSafeEqual(Buffer.from(v1, "hex"), expected);
}`;

export function Developers() {
  const keys = useApi<ApiKeyDto[]>('/api-keys');
  const { busy, run } = useAction();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['monitors:read']);
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ApiKeyDto | null>(null);
  const close = () => (setAdding(false), setCreated(null), setName(''));
  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      setCreated((await api<{ key: string }>('/api-keys', { method: 'POST', body: { name, scopes } })).key);
      keys.reload();
    });
  };
  const base = `${location.origin}/api/v1`;
  return (
    <Page title="Developers">
      <ConnectExtension onCreated={keys.reload} />
      <Card title="API keys" action={<Button className="sm" icon="plus" onClick={() => setAdding(true)}>New key</Button>}>
        <Load res={keys}>{(d) => d.length ? <div className="list">{d.map((k) => <div className="item" key={k.id}><div className="grow"><strong>{k.name}</strong><span className="muted small"><code>{k.prefix}…</code> {k.scopes.join(', ')}, last used <Time iso={k.lastUsedAt} /></span></div><Button className="sm" variant="danger" onClick={() => setRevoking(k)}>Revoke</Button></div>)}</div> : <span className="muted">No keys yet.</span>}</Load>
      </Card>
      <Card title="REST API">
        <div className="prose">
          <p>Send your key as a bearer token. Responses are JSON, and errors look like <code>{'{ "error": { "code", "message" } }'}</code>.</p>
          <pre tabIndex={0}>{`curl ${base}/changes?level=high \\\n  -H "Authorization: Bearer pulse_…"`}</pre>
          <pre tabIndex={0}>{`curl -X POST ${base}/monitors \\\n  -H "Authorization: Bearer pulse_…" -H "Content-Type: application/json" \\\n  -d '{"name":"Admissions","url":"https://example.com/dates","type":"deadline","intervalMinutes":360}'`}</pre>
          <div className="tablewrap" tabIndex={0}><table><thead><tr><th>Endpoint</th><th>Scope</th><th>Purpose</th></tr></thead><tbody>{ENDPOINTS.map(([a, b, c]) => <tr key={a}><td><code>{a}</code></td><td className="nowrap">{b}</td><td>{c}</td></tr>)}</tbody></table></div>
        </div>
      </Card>
      <Card title="Verify a webhook"><div className="prose"><p>Requests from a webhook integration are signed. Reject anything that does not match, or is older than five minutes.</p><pre tabIndex={0}>{VERIFY}</pre></div></Card>
      <Card title="Change engine package">
        <div className="prose">
          <p>The comparison engine is a standalone TypeScript package in <code>packages/change-engine</code>. It runs in Node and in the browser, without this server.</p>
          <pre tabIndex={0}>{`import { PulseEngine } from "@pulse/change-engine";\n\nconst pulse = new PulseEngine();\nconst result = await pulse.compare({\n  previous: { html: "<p>Applications close on January 20.</p>" },\n  current: { html: "<p>Final deadline: January 15.</p>" },\n  context: { type: "deadline", importance: "high" },\n});\n\nconsole.log(result.changes);`}</pre>
        </div>
      </Card>
      {adding && (
        <Dialog title={created ? 'API key created' : 'New API key'} onClose={close}>
          {created ? <div className="stack"><Secret what="key" value={created} /><div className="row end"><Button variant="primary" onClick={close}>Done</Button></div></div> : (
            <form className="stack" onSubmit={create}>
              <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required autoFocus maxLength={60} placeholder="Reporting script" /></Field>
              {SCOPES.map(([s, l]) => <label key={s} className="check"><input type="checkbox" checked={scopes.includes(s)} onChange={() => setScopes((x) => (x.includes(s) ? x.filter((y) => y !== s) : [...x, s]))} />{l}</label>)}
              <div className="row end"><Button onClick={close}>Cancel</Button><Button variant="primary" type="submit" disabled={busy || !scopes.length}>Create key</Button></div>
            </form>
          )}
        </Dialog>
      )}
      {revoking && <Confirm title="Revoke key" action="Revoke key" body={`Anything using “${revoking.name}” will stop working immediately.`} onClose={() => setRevoking(null)} onConfirm={async () => { await api(`/api-keys/${revoking.id}`, { method: 'DELETE' }); setRevoking(null); keys.reload(); }} />}
    </Page>
  );
}
