import { useEffect, useLayoutEffect, useRef, useState, type DependencyList, type MouseEvent } from 'react';

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Publishes the box of the selected child as CSS variables, so one highlight can slide between options. */
export function useSlider<T extends HTMLElement>(selector: string, dep: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    const place = () => {
      const el = box.querySelector<HTMLElement>(selector);
      const vars = el ? { '--x': `${el.offsetLeft}px`, '--y': `${el.offsetTop}px`, '--w': `${el.offsetWidth}px`, '--h': `${el.offsetHeight}px`, '--on': '1' } : { '--on': '0' };
      for (const [k, v] of Object.entries(vars)) box.style.setProperty(k, v);
    };
    place();
    const o = new ResizeObserver(place); // fonts loading or a resize move the options
    o.observe(box);
    const el = box.querySelector(selector);
    if (el) o.observe(el); // a count that arrives later widens the option, not always the box
    return () => o.disconnect();
  }, [selector, dep]);
  return ref;
}

/** Digits roll to their new value; every other character stays put. Screen readers always get the final text. */
export function Odometer({ value }: { value: number | string }) {
  const [ready, setReady] = useState(reducedMotion);
  useEffect(() => {
    const f = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(f);
  }, []);
  const text = String(value);
  return (
    <span className="odometer">
      <span className="sr">{text}</span>
      <span className="reels" aria-hidden="true">
        {[...text].map((c, i) => {
          const place = text.length - i; // counted from the right, so 9 to 10 keeps the units reel
          return /\d/.test(c)
            ? <span key={`d${place}`} className="reel"><span style={{ transform: `translateY(${ready ? -Number(c) * 10 : 0}%)`, transitionDelay: `${i * 60}ms` }}>{'0123456789'.split('').map((n) => <i key={n}>{n}</i>)}</span></span>
            : <span key={`c${place}`}>{c === ' ' ? '\u00a0' : c}</span>;
        })}
      </span>
    </span>
  );
}

const GLYPHS = 'abcdefghkmnoprstuvxyz0123456789$/:#%+';
/** Text that resolves from its previous version into the new one, left to right. Plain text whenever it is at rest. */
export function Decode({ text, from }: { text: string; from?: string | null }) {
  const last = useRef(from ?? text);
  const [frame, setFrame] = useState<string | null>(() => (from && from !== text && text.length <= 240 && !reducedMotion() ? from : null));
  useEffect(() => {
    const old = last.current;
    if (old === text) return;
    if (reducedMotion() || text.length > 240) return void (last.current = text);
    const start = performance.now();
    const time = Math.min(1300, 420 + text.length * 16);
    let f = requestAnimationFrame(function tick(now) {
      const t = Math.max(0, now - start) / time;
      if (t >= 1) {
        last.current = text;
        return setFrame(null);
      }
      const edge = t * (text.length + 10);
      setFrame([...text].map((c, i) => (i < edge - 10 || c === old[i] || /\s/.test(c) ? c : i < edge ? GLYPHS[Math.floor(Math.random() * GLYPHS.length)] : (old[i] ?? ' '))).join(''));
      f = requestAnimationFrame(tick);
    });
    return () => (cancelAnimationFrame(f), setFrame(null));
  }, [text]);
  return frame === null ? <>{text}</> : <><span className="sr">{text}</span><span aria-hidden="true">{frame}</span></>;
}

/** Lights the edge of whichever surface is under the pointer. One listener serves the whole page. */
export function useSpotlight() {
  useEffect(() => {
    const move = (e: PointerEvent) => {
      const el = (e.target as Element).closest?.<HTMLElement>('.card, .changes, .monitors, .figures, .demo');
      if (!el || e.pointerType === 'touch') return;
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', `${e.clientX - r.left}px`);
      el.style.setProperty('--my', `${e.clientY - r.top}px`);
    };
    document.addEventListener('pointermove', move, { passive: true });
    return () => document.removeEventListener('pointermove', move);
  }, []);
}

/** For a link that navigates with a view transition: its text travels to become the next page's heading. */
export const morphTitle = (e: MouseEvent<HTMLElement>) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
  document.querySelector<HTMLElement>('.page-head h1')?.style.setProperty('view-transition-name', 'none');
  e.currentTarget.style.setProperty('view-transition-name', 'title');
};

export type Paint = (c: CanvasRenderingContext2D, w: number, h: number, dt: number) => void;
/** A canvas sized to its box that only animates while on screen. With reduced motion it paints once, with `still` set. */
export function useCanvas(create: (el: HTMLCanvasElement, still: boolean) => Paint, deps: DependencyList) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const c = el.getContext('2d');
    if (!c) return;
    const still = reducedMotion();
    const paint = create(el, still);
    let frame = 0, last = 0;
    const draw = (dt: number) => {
      c.clearRect(0, 0, el.clientWidth, el.clientHeight);
      paint(c, el.clientWidth, el.clientHeight, dt);
    };
    const tick = (now: number) => {
      draw(Math.min(0.05, Math.max(0, now - last) / 1000));
      last = now;
      frame = requestAnimationFrame(tick);
    };
    const resized = new ResizeObserver(() => {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      el.width = Math.round(el.clientWidth * dpr);
      el.height = Math.round(el.clientHeight * dpr);
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(0);
    });
    resized.observe(el);
    const seen = new IntersectionObserver((entries) => {
      cancelAnimationFrame(frame);
      if (still || !entries.at(-1)!.isIntersecting) return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    });
    seen.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      resized.disconnect();
    };
  }, deps);
  return ref;
}
