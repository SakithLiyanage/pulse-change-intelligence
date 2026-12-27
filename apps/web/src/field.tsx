import { useEffect, useRef } from 'react';
import { reducedMotion } from './motion';
import { useTheme } from './theme';

/*
 * The product as a landscape: every dash is a line of text on some page. A pulse sweeps over them, almost all stay quiet,
 * and the one that changed stands up. Decorative, so hidden from assistive technology. The labels are examples.
 */
const EXAMPLES = [['January 20', 'January 15'], ['$129.00', '$94.50'], ['Sold out', 'In stock'], ['Version 4.1', 'Version 5.0']] as const;
const NEAR = 1, FAR = 7.6, ROW = 0.17, COL = 0.17, DRIFT = 0.055, SPEED = 2.3, EVERY = 5.2;

interface Ring { x: number; z: number; age: number }
interface Mark { x: number; z: number; delay: number; age: number; size: number; label: boolean }

const hash = (a: number, b: number) => {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return s - Math.floor(s);
};
const ease = (t: number) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;

/** `horizon` is the share of the height above the plain. `labels` names what changed on the tallest bar. */
export function Field({ horizon = 0.5, labels = false }: { horizon?: number; labels?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const tag = useRef<HTMLDivElement>(null);
  const { shown } = useTheme();

  useEffect(() => {
    const el = canvas.current!;
    const area = el.parentElement!;
    const note = tag.current; // held here: one more frame can run after React has cleared the ref
    const c = el.getContext('2d');
    if (!c) return;
    const css = getComputedStyle(document.documentElement);
    const quiet = css.getPropertyValue('--muted').trim();
    const accent = css.getPropertyValue('--accent').trim();
    const light = shown === 'light';
    const still = reducedMotion();

    let w = 0, h = 0, f = 0, top = 0, depth = 0;
    let time = 0, last = 0, frame = 0, next = 0.9, turn = 0;
    let travelled = 0, warp = still ? 0 : 1, scrolled = scrollY; // warp: 1 is full speed, and the page opens at it
    let rings: Ring[] = [];
    let marks: Mark[] = [];
    const mouse = { x: 0, z: 0, on: 0, target: 0 };

    const size = () => {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      w = el.clientWidth;
      h = el.clientHeight;
      el.width = Math.round(w * dpr);
      el.height = Math.round(h * dpr);
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      f = Math.max(w, 760) * 0.55;
      top = h * horizon;
      depth = (h - top) * 1.12;
    };
    const ground = (px: number, py: number) => {
      const z = Math.min(FAR, depth / Math.max(1, py - top));
      return { x: ((px - w / 2) * z) / f, z };
    };
    const pulse = (x: number, z: number, side: number) => {
      rings.push({ x, z, age: 0 });
      const add = (fx: number, mz: number, s: number, label: boolean) => {
        const mx = (fx * w * mz) / f;
        marks.push({ x: mx, z: mz, size: s, label, age: 0, delay: Math.hypot(mx - x, mz - z) / SPEED });
      };
      note?.replaceChildren(...EXAMPLES[turn % EXAMPLES.length]!.map((t, i) => Object.assign(document.createElement(i ? 'ins' : 'del'), { textContent: t })));
      marks = marks.filter((m) => !m.label);
      add(side * (w < 700 ? 0.2 : 0.3), 2.1, 0.34, true);
      add(-side * 0.38, 2.9, 0.2, false);
      add(side * 0.12, 4.4, 0.26, false);
      turn++;
    };

    const lift = (x: number, z: number) => {
      let y = 0.022 * Math.sin(x * 1.7 + time * 0.5) + 0.022 * Math.sin(z * 2.1 - time * 0.7 + x);
      let hot = 0;
      for (const r of rings) {
        const d = (Math.hypot(x - r.x, z - r.z) - r.age * SPEED) / 0.3;
        if (d > -3 && d < 3) {
          const g = Math.exp(-d * d - r.age * 0.55);
          y += g * 0.17;
          hot += g;
        }
      }
      if (mouse.on > 0.01) {
        const g = Math.exp(-((x - mouse.x) ** 2 + (z - mouse.z) ** 2) / 0.22) * mouse.on;
        y += g * 0.13;
        hot += g * 0.75;
      }
      return [y, hot] as const;
    };

    const draw = () => {
      c.clearRect(0, 0, w, h);
      c.lineCap = 'round';
      const skipped = Math.floor(travelled / ROW);
      const offset = travelled - skipped * ROW;
      for (let i = Math.floor((FAR - NEAR) / ROW); i >= 0; i--) {
        const z = NEAR + i * ROW - offset;
        if (z < 0.7) continue;
        const k = f / z;
        const base = depth / z + top;
        const fog = Math.min(1, (FAR - z) / 4.6);
        const cols = Math.ceil(w / 2 / k / COL) + 1;
        const paths: Path2D[] = [];
        for (let j = -cols; j <= cols; j++) {
          const r = hash(j + 53.3, i + skipped + 7.7);
          if (r < 0.14) continue; // gaps between words
          const x = (j + hash(i + skipped, j + 11.1) * 0.7) * COL; // uneven starts, or the columns line up into seams
          const [y, hot] = lift(x, z);
          const b = hot > 0.55 ? 3 : hot > 0.28 ? 2 : hot > 0.1 ? 1 : 0;
          const p = (paths[b] ??= new Path2D());
          const px = w / 2 + x * k, py = base - y * k;
          p.moveTo(px, py);
          if (warp < 0.02) p.lineTo(px + (0.03 + r * 0.085) * k, py);
          else {
            // At speed a dash smears towards the viewer.
            const near = Math.max(0.72, z - warp * (0.35 + r * 0.5));
            p.lineTo(w / 2 + ((x + (0.03 + r * 0.085) * (1 - warp)) * f) / near, depth / near + top - (y * f) / near);
          }
        }
        c.lineWidth = Math.max(0.8, 5.2 / z);
        paths.forEach((p, b) => {
          c.strokeStyle = b ? accent : quiet;
          c.globalAlpha = fog * (b ? 0.3 + b * 0.2 : light ? 0.3 : 0.24);
          c.stroke(p);
        });
      }
      let labelled = false;
      for (const m of marks) {
        const grow = ease((m.age - m.delay) / 0.7) * (1 - ease((m.age - m.delay - 3.4) / 0.8));
        if (grow <= 0.005 || m.z < 0.8) continue;
        const k = f / m.z;
        const x = w / 2 + m.x * k, y = top + depth / m.z;
        const tall = m.size * grow * k;
        c.globalAlpha = Math.min(1, grow * 1.4) * Math.min(1, (FAR - m.z) / 3);
        c.strokeStyle = accent;
        c.shadowColor = accent;
        c.shadowBlur = light ? 8 : 22;
        c.lineWidth = Math.max(3, 16 / m.z);
        c.beginPath();
        c.moveTo(x, y);
        c.lineTo(x, y - tall);
        c.stroke();
        c.shadowBlur = 0;
        if (m.label && note) {
          labelled = true;
          const half = note.offsetWidth / 2 + 12;
          note.style.opacity = String(ease(grow * 1.6 - 0.6));
          note.style.transform = `translate(${Math.min(w - half, Math.max(half, x))}px, ${y - tall - 16}px) translate(-50%, -100%)`;
        }
      }
      c.globalAlpha = 1;
      if (note && !labelled) note.style.opacity = '0';
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      time += dt;
      // Scrolling pushes the camera forward; it coasts to a stop by itself.
      const speed = Math.min(1, Math.abs(scrollY - scrolled) / Math.max(dt, 0.008) / 2600);
      scrolled = scrollY;
      warp += (speed - warp) * Math.min(1, dt * (speed > warp ? 7 : 2.4));
      const step = dt * (DRIFT + warp * 2.2);
      travelled += step;
      next -= dt;
      mouse.on += (mouse.target - mouse.on) * Math.min(1, dt * 6);
      for (const r of rings) r.age += dt;
      for (const m of marks) {
        m.age += dt;
        m.z -= step;
      }
      rings = rings.filter((r) => r.age < 5);
      marks = marks.filter((m) => m.age < m.delay + 4.4);
      if (next <= 0) {
        next = EVERY;
        pulse(0, 1, turn % 2 ? -1 : 1);
      }
      draw();
      frame = requestAnimationFrame(tick);
    };

    size();
    if (still) {
      pulse(0, 1, 1); // one settled frame: the pulse has passed, the change stands
      for (const m of marks) m.age = m.delay + 1.5;
      rings = [];
    }
    draw();

    // Runs only while it can be seen. Browsers already pause frames in background tabs.
    const seen = new IntersectionObserver(([e]) => {
      cancelAnimationFrame(frame);
      if (!e!.isIntersecting || still) return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    });
    seen.observe(el);
    const resized = new ResizeObserver(() => {
      size();
      draw();
    });
    resized.observe(el);

    const at = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return { y: e.clientY - r.top, ...ground(e.clientX - r.left, e.clientY - r.top) };
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const g = at(e);
      mouse.target = g.y > top + 12 ? 1 : 0;
      if (mouse.target) Object.assign(mouse, { x: g.x, z: g.z });
    };
    const leave = () => void (mouse.target = 0);
    const down = (e: PointerEvent) => {
      const g = at(e);
      if (g.y < top + 12 || (e.target as Element).closest('a, button, input, textarea, label')) return;
      next = EVERY;
      pulse(g.x, g.z, g.x > 0 ? -1 : 1);
    };
    if (!still) {
      area.addEventListener('pointermove', move);
      area.addEventListener('pointerleave', leave);
      area.addEventListener('pointerdown', down);
    }
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      resized.disconnect();
      area.removeEventListener('pointermove', move);
      area.removeEventListener('pointerleave', leave);
      area.removeEventListener('pointerdown', down);
    };
  }, [shown, horizon, labels]);

  return (
    <>
      <canvas ref={canvas} className="landscape" aria-hidden="true" />
      {labels && <div ref={tag} className="landscape-tag" aria-hidden="true" />}
    </>
  );
}
