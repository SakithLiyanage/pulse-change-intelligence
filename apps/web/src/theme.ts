import { useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light' | 'system';
const KEY = 'pulse:theme';
const media = matchMedia('(prefers-color-scheme: light)');
const listeners = new Set<() => void>();

const read = (): Theme => {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'system' ? v : 'dark';
  } catch {
    return 'dark';
  }
};
let current = read();

const apply = () => {
  document.documentElement.dataset.theme = current === 'light' || (current === 'system' && media.matches) ? 'light' : 'dark';
  listeners.forEach((l) => l());
};
media.addEventListener('change', apply);

export function setTheme(t: Theme) {
  current = t;
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* the choice then lasts until the page is closed */
  }
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply();
  const root = document.documentElement;
  root.dataset.vt = 'theme'; // tells the stylesheet to spread this transition out from the switch
  const view = document.startViewTransition(apply);
  view.finished.catch(() => undefined).then(() => delete root.dataset.vt);
  // Leaving the page or switching again skips the animation, which rejects these. The theme is applied either way.
  for (const p of [view.ready, view.finished]) p.catch(() => undefined);
}

/** The user's choice and what is actually shown. */
export function useTheme(): { theme: Theme; shown: 'dark' | 'light' } {
  const s = useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => `${current}:${document.documentElement.dataset.theme}`,
  );
  const [theme, shown] = s.split(':') as [Theme, 'dark' | 'light'];
  return { theme, shown };
}
