import { useMemo, useRef, useState, type PointerEvent } from 'react';
import type { MonitorDto } from '@pulse/shared';
import { useCanvas } from './motion';
import { useTheme } from './theme';
import { ago, plural, words } from './ui';

type Beat = MonitorDto['recentChecks'][number] & { name: string };

/** One heartbeat inside a slot: [share of the slot, height from -1 to 1]. */
const SHAPES: Record<string, Array<[number, number]>> = {
  changed: [[0.12, 0], [0.22, 0.12], [0.32, 0], [0.4, -0.16], [0.52, 1], [0.64, -0.5], [0.72, 0], [0.84, 0.16], [0.94, 0]],
  failed: [[0.3, 0], [0.42, 0.1], [0.54, -0.85], [0.68, 0.08], [0.8, 0]],
  baseline: [[0.3, 0], [0.5, 0.34], [0.7, 0]],
};
const QUIET: Array<[number, number]> = [[0.34, 0], [0.5, 0.13], [0.66, 0]];
const MAX = 40;

/** The latest checks across monitors as one heartbeat: spikes are changes, dips are failures. */
export function Vitals({ monitors }: { monitors: MonitorDto[] }) {
  const { shown } = useTheme();
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const beats = useMemo<Beat[]>(
    () => monitors.flatMap((m) => m.recentChecks.map((c) => ({ ...c, name: m.name }))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-MAX),
    [monitors],
  );
  const slots = Math.max(24, beats.length);
  const lead = slots - beats.length;
  const count = (s: string) => beats.filter((b) => b.status === s).length;
  const sweep = useRef(0);

  const canvas = useCanvas((_, still) => {
    const css = getComputedStyle(document.documentElement);
    const color = (v: string) => css.getPropertyValue(v).trim();
    const accent = color('--accent'), quiet = color('--line-strong'), bad = color('--bad');
    return (c, w, h, dt) => {
      const mid = h * 0.62, up = h * 0.5, sw = w / slots;
      const pts: Array<[number, number]> = [[0, mid]];
      beats.forEach((b, i) => {
        for (const [x, y] of SHAPES[b.status] ?? QUIET) pts.push([(lead + i + x) * sw, mid - y * (y > 0 ? up : h * 0.32)]);
      });
      pts.push([w, mid]);
      const line = new Path2D();
      pts.forEach(([x, y], i) => (i ? line.lineTo(x, y) : line.moveTo(x, y)));
      c.lineJoin = c.lineCap = 'round';
      c.lineWidth = 1.5;
      c.strokeStyle = still ? accent : quiet;
      c.stroke(line);

      sweep.current = (sweep.current + dt / 5.5) % 1;
      const head = sweep.current * w * 1.6;
      beats.forEach((b, i) => {
        if (b.status !== 'changed' && b.status !== 'failed') return;
        const x = (lead + i + (b.status === 'changed' ? 0.52 : 0.54)) * sw;
        const y = b.status === 'changed' ? mid - up : mid + h * 0.32 * 0.85;
        const since = (head - x) / w; // the dot flares as the sweep passes over it
        const flare = since > 0 ? Math.exp(-since * 9) : 0;
        c.fillStyle = b.status === 'changed' ? accent : bad;
        c.globalAlpha = flare * 0.25;
        c.beginPath();
        c.arc(x, y, 4 + 14 * (1 - flare), 0, 7);
        c.fill();
        c.globalAlpha = 1;
        c.beginPath();
        c.arc(x, y, 2.5 + flare * 2, 0, 7);
        c.fill();
      });
      if (still) return;

      const tail = w * 0.45;
      const glow = c.createLinearGradient(head - tail, 0, head, 0);
      glow.addColorStop(0, `${accent}00`);
      glow.addColorStop(1, accent);
      c.save();
      c.beginPath();
      c.rect(head - tail, 0, tail, h);
      c.clip();
      c.strokeStyle = glow;
      c.lineWidth = 2.2;
      c.shadowColor = accent;
      c.shadowBlur = shown === 'dark' ? 12 : 5;
      c.stroke(line);
      c.restore();
      if (head > w) return;
      const n = pts.findIndex(([x]) => x >= head);
      const [x2, y2] = pts[Math.max(1, n)]!, [x1, y1] = pts[Math.max(1, n) - 1]!;
      c.fillStyle = shown === 'dark' ? '#fff' : accent;
      c.shadowColor = accent;
      c.shadowBlur = 16;
      c.beginPath();
      c.arc(head, y1 + ((y2 - y1) * (head - x1)) / (x2 - x1 || 1), 3, 0, 7);
      c.fill();
      c.shadowBlur = 0;
    };
  }, [beats, shown]);

  const move = (e: PointerEvent) => {
    const r = box.current!.getBoundingClientRect();
    const i = Math.floor(((e.clientX - r.left) / r.width) * slots) - lead;
    setHover(beats[i] ? i : null);
  };
  const h = hover === null ? undefined : beats[hover];
  const at = hover === null ? 0 : ((lead + hover + 0.5) / slots) * 100;
  return (
    <section className="card vitals">
      <div className="card-head"><h2>Latest checks</h2><span className="muted small">Spikes are changes, dips are failures</span></div>
      <div className="plot" ref={box} onPointerMove={move} onPointerLeave={() => setHover(null)}>
        <canvas ref={canvas} role="img" aria-label={beats.length ? `Latest ${plural(beats.length, 'check')}: ${count('changed')} changed, ${count('failed')} failed` : 'No checks yet'} />
        {h && <><i className="cursor" style={{ left: `${at}%` }} /><div className="tip" style={{ left: `clamp(110px, ${at}%, calc(100% - 110px))` }}><b className="clip">{h.name}</b>{words(h.status)}, {ago(h.at)}</div></>}
      </div>
    </section>
  );
}
