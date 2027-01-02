import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icon } from './icons';
import { Button } from './ui';

/** Filters live in the address, so a filtered list can be bookmarked, shared and restored with Back. */
export function useFilters(...keys: string[]) {
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const set = (k: string, v: string) => setParams((p) => {
    if (v) p.set(k, v);
    else p.delete(k);
    if (k !== 'page') p.delete('page');
    return p;
  }, { replace: true });
  const clear = () => setParams((p) => {
    for (const k of [...keys, 'page']) p.delete(k);
    return p;
  }, { replace: true });
  return { params, get, set, clear, active: keys.some(get) };
}
type Filters = ReturnType<typeof useFilters>;

const PAGE_SIZE = 50;

/** The filters as a request for one page of results, and the page number, which also lives in the address. */
export function pageOf(f: Filters) {
  const n = Number(f.get('page'));
  const page = Number.isSafeInteger(n) && n > 0 ? n : 0;
  const query = new URLSearchParams(f.params);
  query.delete('page');
  query.set('limit', String(PAGE_SIZE));
  query.set('offset', String(page * PAGE_SIZE));
  return { page, query };
}

/** Render it for an empty page too: when the last items of the last page are gone, it goes back to one that has some. */
export function Pager({ filters: f, total }: { filters: Filters; total: number }) {
  const { page } = pageOf(f);
  const last = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
  const go = (n: number) => f.set('page', n ? String(n) : '');
  useEffect(() => {
    if (page > last) go(last);
  });
  if (total <= PAGE_SIZE || page > last) return null;
  const turn = (n: number) => (go(n), window.scrollTo({ top: 0 }));
  return (
    <nav className="row end" aria-label="Pages">
      <span className="muted">{page * PAGE_SIZE + 1} to {Math.min(total, (page + 1) * PAGE_SIZE)} of {total}</span>
      <Button disabled={page === 0} onClick={() => turn(page - 1)}>Previous</Button>
      <Button disabled={page === last} onClick={() => turn(page + 1)}>Next</Button>
    </nav>
  );
}

export function SearchBox({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const [text, setText] = useState(value);
  const sent = useRef(value);
  const input = useRef<HTMLInputElement>(null);
  const send = (v: string) => onChange((sent.current = v));
  useEffect(() => {
    if (value === sent.current) return; // our own update coming back; the user may have typed on since
    sent.current = value;
    setText(value);
  }, [value]);
  useEffect(() => {
    if (text.trim() === sent.current) return;
    const t = setTimeout(() => send(text.trim()), 250);
    return () => clearTimeout(t);
  });
  useEffect(() => {
    const slash = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest('input, textarea, select, dialog')) return;
      e.preventDefault();
      input.current?.focus();
    };
    window.addEventListener('keydown', slash);
    return () => window.removeEventListener('keydown', slash);
  }, []);
  return (
    <div className="search">
      <Icon name="search" />
      <input ref={input} type="text" role="searchbox" aria-label={label} placeholder={label} maxLength={200} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setText(''), send(''))} />
      {text ? <button type="button" aria-label="Clear search" onClick={() => (setText(''), send(''), input.current?.focus())}><Icon name="close" /></button> : <span className="kbd" aria-hidden="true">/</span>}
    </div>
  );
}

export interface FilterDef {
  key: string;
  /** What is being filtered: "Importance". */
  name: string;
  /** The choice that filters nothing: "Any importance". */
  any: string;
  options: Array<[value: string, label: string]>;
}

/** Search, choices and order in one row; under it what was found and every active filter, each removable. */
export function FilterBar({ filters: f, tabs, search, defs, sort, found }: { filters: Filters; tabs?: ReactNode; search?: string; defs: FilterDef[]; sort?: Array<[string, string]>; found?: string }) {
  const chips = [
    ...(search && f.get('q') ? [{ key: 'q', text: `“${f.get('q')}”`, name: 'search' }] : []),
    ...defs.filter((d) => f.get(d.key)).map((d) => ({ key: d.key, name: d.name, text: d.options.find(([v]) => v === f.get(d.key))?.[1] ?? f.get(d.key) })),
  ];
  return (
    <section className={`filterbar ${search ? '' : 'slim'}`} aria-label="Filters">
      {tabs}
      <div className="filters">
        {search && <SearchBox label={search} value={f.get('q')} onChange={(v) => f.set('q', v)} />}
        {defs.map((d) => (
          <select key={d.key} aria-label={d.name} className={f.get(d.key) ? 'set' : ''} value={f.get(d.key)} onChange={(e) => f.set(d.key, e.target.value)}>
            <option value="">{d.any}</option>
            {d.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        ))}
        {sort && <select aria-label="Sort by" className="sort" value={f.get('sort') || sort[0]![0]} onChange={(e) => f.set('sort', e.target.value === sort[0]![0] ? '' : e.target.value)}>{sort.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}
      </div>
      {(found || chips.length > 0) && (
        <div className="found">
          <span className="muted" role="status">{found}</span>
          {chips.map((c) => <button type="button" className="chip" key={c.key} aria-label={`Remove filter ${c.name}: ${c.text}`} onClick={() => f.set(c.key, '')}><span className="clip">{c.text}</span><Icon name="close" /></button>)}
          {chips.length > 0 && <button type="button" className="link" onClick={f.clear}>Clear all</button>}
        </div>
      )}
    </section>
  );
}

/** A tab label with how many items are behind it. */
export const Counted = ({ label, n }: { label: string; n: number | undefined }) => <>{label}{n !== undefined && <span className="n">{n}</span>}</>;
