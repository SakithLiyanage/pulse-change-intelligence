import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { CollectionDto, MonitorDto } from '@pulse/shared';
import { api, useApi } from '../api';
import { Button, Card, Confirm, Dialog, Empty, Field, Load, Page, plural, StatusPill, useAction } from '../ui';

function CollectionDialog({ collection, onClose, onSaved }: { collection?: CollectionDto; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(collection?.name ?? '');
  const [color, setColor] = useState(collection?.color ?? '#7c6cf2');
  const { busy, run } = useAction();
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api(collection ? `/collections/${collection.id}` : '/collections', { method: collection ? 'PATCH' : 'POST', body: { name, color } });
      onSaved();
    }, collection ? 'Saved' : 'Collection created');
  };
  return (
    <Dialog title={collection ? 'Edit collection' : 'New collection'} onClose={onClose}>
      <form className="stack" onSubmit={save}>
        <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'nowrap' }}>
          <div className="grow"><Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required autoFocus maxLength={60} placeholder="University" /></Field></div>
          <Field label="Color"><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></Field>
        </div>
        <div className="row end"><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" disabled={busy}>{collection ? 'Save' : 'Create'}</Button></div>
      </form>
    </Dialog>
  );
}

export function Collections() {
  const res = useApi<CollectionDto[]>('/collections');
  const { run } = useAction();
  const [editing, setEditing] = useState<CollectionDto | 'new' | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<CollectionDto | null>(null);
  const members = useApi<{ items: MonitorDto[] }>(open ? `/monitors?collectionId=${open}&limit=200` : null);
  const create = <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>New collection</Button>;
  return (
    <Page title="Collections" sub="Group monitors by project, course or shopping list." actions={res.data?.length ? create : undefined}>
      <Load res={res}>{(d) => (
        <Card>{d.length ? <div className="list">{d.map((c) => (
          <div key={c.id}>
            <div className="item">
              <i className="swatch" style={{ background: c.color }} />
              <div className="grow"><strong>{c.name}</strong><span className="muted small">{plural(c.monitorCount, 'monitor')}</span></div>
              <Button className="sm" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? null : c.id)}>{open === c.id ? 'Hide' : 'Show'}</Button>
              <Button className="sm" variant="ghost" icon="edit" aria-label={`Edit ${c.name}`} onClick={() => setEditing(c)} />
              <Button className="sm" variant="ghost" icon="trash" aria-label={`Delete ${c.name}`} onClick={() => setDeleting(c)} />
            </div>
            {open === c.id && <div style={{ padding: '0 0 12px 22px' }}><Load res={members}>{(m) => m.items.length ? <div className="list">{m.items.map((x) => <div className="item" key={x.id}><Link className="grow" to={`/app/monitors/${x.id}`}><strong>{x.name}</strong><span className="muted small">{x.host}</span></Link><StatusPill status={x.status} /><Button className="sm" variant="ghost" onClick={() => run(async () => { await api(`/collections/${c.id}/monitors/remove`, { method: 'POST', body: { monitorIds: [x.id] } }); members.reload(); res.reload(); })}>Remove</Button></div>)}</div> : <p className="muted">Select monitors on the <Link className="link" to="/app/monitors">Monitors page</Link> and choose “Add to collection”.</p>}</Load></div>}
          </div>
        ))}</div> : <Empty title="No collections yet">{create}</Empty>}</Card>
      )}</Load>
      {editing && <CollectionDialog collection={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), res.reload())} />}
      {deleting && <Confirm title="Delete collection" action="Delete collection" body={`Delete “${deleting.name}”? Its monitors are kept.`} onClose={() => setDeleting(null)} onConfirm={async () => { await api(`/collections/${deleting.id}`, { method: 'DELETE' }); setDeleting(null); res.reload(); }} />}
    </Page>
  );
}
