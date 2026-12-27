export interface Connection {
  apiUrl: string;
  apiKey: string;
  dashboardUrl: string;
  email: string;
}

export const getConnection = async (): Promise<Connection | null> => ((await chrome.storage.local.get('connection')).connection as Connection | undefined) ?? null;
export const setConnection = (c: Connection | null) => (c ? chrome.storage.local.set({ connection: c }) : chrome.storage.local.remove('connection'));

export async function call<T>(conn: Pick<Connection, 'apiUrl' | 'apiKey'>, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${conn.apiUrl}/api/v1${path}`, {
      method: init.method ?? 'GET',
      credentials: 'omit',
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${conn.apiKey}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new Error(`Cannot reach PULSE at ${conn.apiUrl}.`);
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error?.details?.[0]?.message ?? body?.error?.message ?? `PULSE returned HTTP ${res.status}.`);
  if (body === null) throw new Error(`${conn.apiUrl} did not answer like a PULSE server.`);
  return body as T;
}

/** Small DOM builder. Text is always set with textContent, so page and server strings are never parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & { attrs?: Record<string, string> } = {}, ...children: Array<Node | string | null | false>): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { attrs, ...rest } = props;
  Object.assign(el, rest);
  for (const [k, v] of Object.entries(attrs ?? {})) el.setAttribute(k, v);
  el.append(...children.filter((c): c is Node | string => c !== null && c !== false));
  return el;
}

export const FREQUENCY_OPTIONS: Array<[number, string]> = [[15, '15 minutes'], [30, '30 minutes'], [60, 'hour'], [180, '3 hours'], [360, '6 hours'], [720, '12 hours'], [1440, 'day'], [10080, 'week']];

export function select(options: Array<[string | number, string]>, value: string | number, label: string): HTMLSelectElement {
  const el = h('select', { attrs: { 'aria-label': label } }, ...options.map(([v, l]) => h('option', { value: String(v) }, l)));
  el.value = String(value);
  return el;
}
