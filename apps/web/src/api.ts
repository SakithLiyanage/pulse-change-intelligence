import { useCallback, useEffect, useRef, useState } from 'react';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      headers: init.body === undefined ? {} : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'Cannot reach the PULSE server. Check that it is running.');
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('pulse:signed-out'));
    const details = body?.error?.details;
    const message = Array.isArray(details) && details[0]?.message ? details[0].message : body?.error?.message;
    throw new ApiError(res.status, body?.error?.code ?? 'UNKNOWN', message ?? `Request failed (${res.status}).`);
  }
  return body as T;
}

export interface Resource<T> {
  data: T | null;
  error: string | null;
  reload: () => void;
  /** True while `keep` shows the previous query's data. */
  stale: boolean;
}

/**
 * Fetch on mount / path change, optionally polling while the tab is visible. Stale responses are dropped.
 * `keep` goes on showing the old data until the new path answers, so a filtered list does not blink.
 */
export function useApi<T>(path: string | null, pollMs = 0, keep = false): Resource<T> {
  const [state, set] = useState<{ path: string | null; data: T | null; error: string | null }>({ path: null, data: null, error: null });
  const seq = useRef(0);
  const reload = useCallback(() => {
    if (!path) return;
    const id = ++seq.current;
    api<T>(path).then(
      (data) => id === seq.current && set({ path, data, error: null }),
      (e: Error) => id === seq.current && set((s) => ({ path, data: s.path === path ? s.data : null, error: e.message })),
    );
  }, [path]);
  useEffect(() => {
    reload();
    if (!pollMs) return;
    const t = setInterval(() => !document.hidden && reload(), pollMs);
    return () => clearInterval(t);
  }, [reload, pollMs]);
  const current = state.path === path;
  return { stale: !current && state.data !== null, data: current || (keep && path) ? state.data : null, error: current ? state.error : null, reload };
}
