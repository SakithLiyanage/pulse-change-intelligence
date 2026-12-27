/** Inline SVG charts. The two series colors are validated for color-vision deficiency on --surface. */
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Odometer } from './motion';
import { full, words } from './ui';

const H = 180;
const LEFT = 40;
const BOTTOM = 24;
const TOP = 12;

/** Draw at the real pixel width, so labels keep their size on small screens. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, set] = useState(640);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => set(Math.max(240, Math.round(e!.contentRect.width))));
    o.observe(ref.current!);
    return () => o.disconnect();
  }, []);
  return { ref, W: width };
}

const niceMax = (max: number) => {
  const p = 10 ** Math.floor(Math.log10(Math.max(1, max)));
  return [1, 2, 4, 10].map((m) => m * p).find((v) => v >= max) ?? max;
};
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Column with a rounded data end and a square baseline. */
const column = (x: number, y: number, w: number, h: number) => {
  const k = Math.min(4, h);
  return `M${x},${y + h}V${y + k}q0,${-k} ${k},${-k}h${w - 2 * k}q${k},0 ${k},${k}V${y + h}Z`;
};

export function ChangesChart({ data }: { data: Array<{ day: string; count: number; important: number }> }) {
  const { ref, W } = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const every = W < 420 ? 4 : 3;
  const max = niceMax(Math.max(...data.map((d) => d.count), 2));
  const band = (W - LEFT) / data.length;
  const y = (v: number) => TOP + (H - TOP - BOTTOM) * (1 - v / max);
  const bw = Math.min(24, band * 0.6);
  const h = hover === null ? null : data[hover];
  return (
    <figure className="chart">
      <div className="legend">
        <span><i style={{ background: 'var(--c2)' }} />High or critical</span>
        <span><i style={{ background: 'var(--c1)' }} />Other changes</span>
      </div>
      <div className="plot" ref={ref} onMouseLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Changes detected per day over the last 14 days">
          {[0, max / 2, max].map((v) => (
            <g key={v}>
              <line x1={LEFT} x2={W} y1={y(v)} y2={y(v)} className="grid" />
              <text x={LEFT - 8} y={y(v) + 4} textAnchor="end">{v}</text>
            </g>
          ))}
          {data.map((d, i) => {
            const x = LEFT + band * i + (band - bw) / 2;
            const imp = y(0) - y(d.important);
            const oth = y(0) - y(d.count - d.important);
            const gap = imp && oth ? 2 : 0;
            return (
              <g key={d.day}>
                {hover === i && <rect x={LEFT + band * i} y={TOP} width={band} height={H - TOP - BOTTOM} className="band" />}
                {imp > 0 && (oth > 0 ? <rect className="column" style={{ animationDelay: `${i * 35}ms` }} x={x} y={y(0) - imp} width={bw} height={imp} fill="var(--c2)" /> : <path className="column" style={{ animationDelay: `${i * 35}ms` }} d={column(x, y(0) - imp, bw, imp)} fill="var(--c2)" />)}
                {oth > 0 && <path className="column" style={{ animationDelay: `${i * 35 + 120}ms` }} d={column(x, y(0) - imp - oth, bw, oth - gap)} fill="var(--c1)" />}
                {i % every === 1 && <text x={x + bw / 2} y={H - 6} textAnchor="middle">{day(d.day)}</text>}
                <rect x={LEFT + band * i} y={0} width={band} height={H} fill="transparent" onMouseEnter={() => setHover(i)} />
              </g>
            );
          })}
        </svg>
        {h && (
          <div className="tip" style={{ left: `${Math.min(88, Math.max(14, ((LEFT + band * (hover! + 0.5)) / W) * 100))}%` }}>
            <b>{day(h.day)}</b>{h.count} change{h.count === 1 ? '' : 's'}, {h.important} high or critical
          </div>
        )}
      </div>
      <details>
        <summary>View as table</summary>
        <table>
          <thead><tr><th>Day (UTC)</th><th>All changes</th><th>High or critical</th></tr></thead>
          <tbody>{data.map((d) => <tr key={d.day}><td>{day(d.day)}</td><td>{d.count}</td><td>{d.important}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}

/** Horizontal bars, one series. Every bar carries its value, so no axis or tooltip is needed. */
export function Bars({ label, rows }: { label: string; rows: Array<{ key: string; label: ReactNode; value: number }> }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return <ul className="bars" aria-label={label}>{rows.map((r) => <li key={r.key}><span>{r.label}</span><span className="num">{r.value}</span><i style={{ width: `${(r.value / max) * 100}%` }} /></li>)}</ul>;
}

/** Importance out of 100 as a dial of ticks that light up to the score. */
export function Gauge({ score, level }: { score: number; level: string }) {
  const ticks = 41;
  return (
    <div className={`gauge l-${level}`} role="img" aria-label={`Importance ${score} of 100, ${words(level)}`}>
      <svg viewBox="0 0 200 108">
        {Array.from({ length: ticks }, (_, i) => (
          <line key={i} x1="14" y1="100" x2="30" y2="100" transform={`rotate(${(i / (ticks - 1)) * 180} 100 100)`} className={i <= (score / 100) * (ticks - 1) ? 'lit' : ''} style={{ animationDelay: `${200 + i * 22}ms` }} />
        ))}
      </svg>
      <div><b><Odometer value={score} /></b><span>of 100</span></div>
    </div>
  );
}

export interface PricePoint {
  at: string;
  value: number;
  currency: string | null;
}

/** Step line: a price holds until the next check observes a different one. */
export function PriceChart({ points }: { points: PricePoint[] }) {
  const { ref, W } = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const vals = points.map((p) => p.value);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo) * 0.15 || hi * 0.05 || 1;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const t0 = Date.parse(first.at);
  const span = Date.parse(last.at) - t0 || 1;
  const x0 = LEFT + 24;
  const x1 = W - 76;
  const x = (iso: string) => x0 + ((Date.parse(iso) - t0) / span) * (x1 - x0);
  const y = (v: number) => TOP + (H - TOP - BOTTOM) * (1 - (v - lo + pad) / (hi - lo + 2 * pad));
  const money = (v: number) => v.toLocaleString('en', { maximumFractionDigits: 2 });
  const path = points.map((p, i) => (i ? `H${x(p.at)}V${y(p.value)}` : `M${x(p.at)},${y(p.value)}`)).join('');
  const h = hover === null ? null : points[hover]!;
  const dot = h ?? last;
  const move = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    setHover(points.reduce((b, p, i) => (Math.abs(x(p.at) - px) < Math.abs(x(points[b]!.at) - px) ? i : b), 0));
  };
  return (
    <figure className="chart">
      <div className="plot" ref={ref} onMouseLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Price history${last.currency ? ` in ${last.currency}` : ''}`} onMouseMove={move}>
          {(lo === hi ? [lo] : [lo, hi]).map((v) => (
            <g key={v}>
              <line x1={x0} x2={x1} y1={y(v)} y2={y(v)} className="grid" />
              <text x={x0 - 8} y={y(v) + 4} textAnchor="end">{money(v)}</text>
            </g>
          ))}
          <defs><linearGradient id="price-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--c1)" stopOpacity=".28" /><stop offset="1" stopColor="var(--c1)" stopOpacity="0" /></linearGradient></defs>
          <path className="step" d={`${path}V${H - BOTTOM}H${x(first.at)}Z`} fill="url(#price-fill)" />
          <path className="step" d={path} fill="none" stroke="var(--c1)" strokeWidth="2" strokeLinejoin="round" />
          {h && <line x1={x(h.at)} x2={x(h.at)} y1={TOP} y2={H - BOTTOM} className="cross" />}
          {!h && <circle className="sonar" cx={x(last.at)} cy={y(last.value)} r="5" fill="var(--c1)" />}
          <circle cx={x(dot.at)} cy={y(dot.value)} r="5" fill="var(--c1)" stroke="var(--surface)" strokeWidth="2" />
          <text className="strong" x={x1 + 12} y={y(last.value) + 4}>{money(last.value)}</text>
        </svg>
        {h && (
          <div className="tip" style={{ left: `${Math.min(84, Math.max(16, (x(h.at) / W) * 100))}%` }}>
            <b>{h.currency} {money(h.value)}</b>{full(h.at)}
          </div>
        )}
      </div>
      <details>
        <summary>View as table</summary>
        <table>
          <thead><tr><th>Checked</th><th>Price</th></tr></thead>
          <tbody>{points.map((p) => <tr key={p.at}><td>{full(p.at)}</td><td>{p.currency} {money(p.value)}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}
