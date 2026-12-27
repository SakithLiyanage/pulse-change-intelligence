import { useRef } from 'react';
import { Icon, type IconName } from './icons';
import { useCanvas } from './motion';
import { useTheme } from './theme';

const SOURCES: Array<[IconName, string]> = [['price', 'Prices'], ['deadline', 'Deadlines'], ['job', 'Job lists'], ['documentation', 'Docs'], ['research', 'Research']];
const CHANNELS: Array<[IconName, string]> = [['bell', 'Browser'], ['mail', 'Email'], ['chat', 'Slack'], ['chat', 'Discord'], ['webhook', 'Webhook']];
const EVERY = 0.13, HOT = 24; // one check in 24 finds something

interface Packet { lane: number; t: number; v: number; hot: boolean; out: boolean }
interface Spark { x: number; y: number; vx: number; vy: number; life: number }
type P = readonly [number, number];

/** Checks stream in, nearly all of them dissolve at the filter, and the one that matters reaches every channel. */
export function Signal() {
  const stage = useRef<HTMLDivElement>(null);
  const read = useRef<HTMLElement>(null);
  const told = useRef<HTMLElement>(null);
  const { shown } = useTheme();
  const canvas = useCanvas((_, still) => {
    const css = getComputedStyle(document.documentElement);
    const accent = css.getPropertyValue('--accent').trim(), quiet = css.getPropertyValue('--muted').trim(), wire = css.getPropertyValue('--line-strong').trim();
    const root = stage.current!;
    const ins = [...root.querySelectorAll<HTMLElement>('.from li')], outs = [...root.querySelectorAll<HTMLElement>('.to li')];
    const core = root.querySelector<HTMLElement>('.core')!;
    let packets: Packet[] = [], sparks: Spark[] = [], rings: number[] = [];
    let next = 0, sent = 0, reads = 0, alerts = 0, heat = 0;

    const flash = (el: HTMLElement) => el.animate(
      [{ borderColor: accent, boxShadow: `0 0 0 0 ${accent}88`, transform: 'scale(1.05)' }, { boxShadow: `0 0 0 14px ${accent}00`, transform: 'none' }],
      { duration: 900, easing: 'cubic-bezier(.2,.8,.2,1)' },
    );
    return (c, w, _h, dt) => {
      const flat = w > 700; // sideways on wide screens, top to bottom on narrow ones
      const mid = (e: HTMLElement, side: number): P => (flat
        ? [e.offsetLeft + e.offsetWidth * (0.5 + side / 2), e.offsetTop + e.offsetHeight / 2]
        : [e.offsetLeft + e.offsetWidth / 2, e.offsetTop + e.offsetHeight * (0.5 + side / 2)]);
      const inA = ins.map((e) => mid(e, 1)), outB = outs.map((e) => mid(e, -1));
      const hub = mid(core, 0), hubIn = mid(core, -1), hubOut = mid(core, 1);
      const ends = (p: { lane: number; out: boolean }): [P, P] => (p.out ? [hubOut, outB[p.lane]!] : [inA[p.lane]!, hubIn]);
      const at = ([a, b]: [P, P], t: number): P => {
        const u = 1 - t, k0 = u ** 3 + 3 * u * u * t, k1 = 1 - k0; // both handles sit level with their own end
        const m = 1.5 * u * u * t + 1.5 * u * t * t + t ** 3;
        return flat ? [a[0] + (b[0] - a[0]) * m, a[1] * k0 + b[1] * k1] : [a[0] * k0 + b[0] * k1, a[1] + (b[1] - a[1]) * m];
      };

      c.lineWidth = 1;
      c.strokeStyle = wire;
      c.globalAlpha = 0.75;
      for (const out of [false, true]) for (let lane = 0; lane < 5; lane++) {
        const e = ends({ lane, out });
        c.beginPath();
        for (let i = 0; i <= 24; i++) c.lineTo(...at(e, i / 24));
        c.stroke();
      }
      c.globalAlpha = 1;
      if (still) return;

      next -= dt;
      if (next <= 0) {
        next = EVERY * (0.6 + Math.random() * 0.8);
        packets.push({ lane: Math.floor(Math.random() * 5), t: 0, v: 0.36 + Math.random() * 0.24, hot: ++sent % HOT === 8, out: false });
      }
      const born: Packet[] = [];
      packets = packets.filter((p) => {
        p.t += dt * (p.hot ? 0.55 : p.v);
        if (p.t < 1) return true;
        if (p.out) flash(outs[p.lane]!);
        else {
          read.current!.textContent = String(++reads);
          if (p.hot) {
            told.current!.textContent = String(++alerts);
            heat = 1;
            rings.push(0);
            for (let lane = 0; lane < 5; lane++) born.push({ lane, t: -lane * 0.05, v: 0.5, hot: true, out: true });
          } else {
            for (let i = 0; i < 4; i++) {
              const push = 26 + Math.random() * 50, side = (Math.random() - 0.5) * 80;
              sparks.push({ x: hubIn[0], y: hubIn[1], vx: flat ? -push : side, vy: flat ? side : -push, life: 1 });
            }
          }
        }
        return false;
      }).concat(born);

      c.lineCap = 'butt'; // round caps would overlap and bead the fading tail
      for (const p of packets) {
        if (p.t < 0) continue;
        const e = ends(p);
        const tail = p.hot ? 0.2 : 0.05, steps = p.hot ? 14 : 4;
        c.strokeStyle = p.hot ? accent : quiet;
        c.lineWidth = p.hot ? 3 : 2;
        c.shadowColor = accent;
        c.shadowBlur = p.hot ? 14 : 0;
        for (let i = 0; i < steps; i++) {
          const a = p.t - (tail * i) / steps, b = p.t - (tail * (i + 1)) / steps;
          if (b < 0) break;
          c.globalAlpha = (1 - i / steps) * (p.hot ? 1 : 0.6);
          c.beginPath();
          c.moveTo(...at(e, a));
          c.lineTo(...at(e, b));
          c.stroke();
        }
      }
      c.shadowBlur = 0;
      c.fillStyle = quiet;
      sparks = sparks.filter((s) => (s.life -= dt * 1.7) > 0);
      for (const s of sparks) {
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        c.globalAlpha = s.life * 0.6;
        c.fillRect(s.x, s.y, 2, 2);
      }
      rings = rings.map((r) => r + dt * 0.8).filter((r) => r < 1);
      c.strokeStyle = accent;
      for (const r of rings) for (const lag of [0, 0.16]) {
        const g = r - lag;
        if (g <= 0) continue;
        c.globalAlpha = (1 - g) ** 2 * 0.8;
        c.lineWidth = 2;
        c.beginPath();
        c.arc(hub[0], hub[1], core.offsetWidth * 0.55 + (1 - (1 - g) ** 3) * 150, 0, 7);
        c.stroke();
      }
      c.globalAlpha = 1;
      heat = Math.max(0, heat - dt * 0.9);
      core.style.setProperty('--heat', heat.toFixed(3));
    };
  }, [shown]);

  const node = ([icon, label]: [IconName, string]) => <li key={label}><Icon name={icon} />{label}</li>;
  return (
    <section className="signal">
      <div className="signal-head">
        <h2>Nearly every check ends in silence.</h2>
        <p>PULSE keeps reading so you can stop. When the meaning does change, every channel you turned on hears about it.</p>
      </div>
      <div className="signal-stage" ref={stage} aria-hidden="true">
        <canvas ref={canvas} />
        <ul className="from">{SOURCES.map(node)}</ul>
        <div className="core"><svg viewBox="0 0 32 32"><path d="M3 17h7l3-8 5 15 3-7h8" pathLength="1" /><path d="M3 17h7l3-8 5 15 3-7h8" pathLength="1" className="run" /></svg></div>
        <ul className="to">{CHANNELS.map(node)}</ul>
      </div>
      <p className="signal-tally" aria-hidden="true">In this animation so far: <b ref={read}>0</b> checks, <b ref={told}>0</b> worth telling you about</p>
    </section>
  );
}
