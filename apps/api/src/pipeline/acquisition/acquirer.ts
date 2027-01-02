/**
 * Content acquisition: robots.txt, per-host politeness, status/content-type handling and decoding.
 * Pages whose content is built by JavaScript are rendered with BrowserRenderer.
 */
import { needsRendering, type BrowserRenderer } from './browser.js';
import { FetchError, safeFetch, type SafeFetchOptions } from './safe-fetch.js';

export interface Acquired {
  html: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  bytes: number;
  rendered: boolean;
}

/** auto: render only when the plain HTML is an empty shell. */
export type Rendering = 'auto' | 'always' | 'never';

export interface Acquirer {
  acquire(url: string, rendering?: Rendering): Promise<Acquired>;
  close?(): Promise<void>;
}

export interface HttpAcquirerOptions extends SafeFetchOptions {
  respectRobots: boolean;
  perHostDelayMs: number;
}

export class HttpAcquirer implements Acquirer {
  private readonly robotsCache = new Map<string, { rules: RobotsRules; expires: number }>();
  private readonly lastHit = new Map<string, number>();

  constructor(
    private readonly opts: HttpAcquirerOptions,
    private readonly renderer: BrowserRenderer | null = null,
  ) {}

  async close() {
    await this.renderer?.close();
  }

  async acquire(url: string, rendering: Rendering = 'auto'): Promise<Acquired> {
    const target = new URL(url);
    if (this.opts.respectRobots) {
      const rules = await this.robots(target);
      if (!rules.isAllowed(target.pathname + target.search)) {
        throw new FetchError('ROBOTS_DISALLOWED', 'The website’s robots.txt does not allow automated access to this page.');
      }
    }
    await this.politeness(target.host);
    const res = await safeFetch(url, this.opts);

    if (res.status === 401 || res.status === 403) {
      throw new FetchError('AUTH_REQUIRED', `The website requires sign-in or refused access (HTTP ${res.status}).`, false, res.status);
    }
    if (res.status === 429 || res.status >= 500) {
      throw new FetchError('HTTP_ERROR', `The website returned HTTP ${res.status}.`, true, res.status);
    }
    if (res.status >= 400) throw new FetchError('HTTP_ERROR', `The website returned HTTP ${res.status}.`, false, res.status);

    const type = (res.contentType ?? '').toLowerCase();
    const isHtml = !type || type.includes('html') || type.includes('xml');
    const isText = type.startsWith('text/plain');
    if (!isHtml && !isText) throw new FetchError('UNSUPPORTED_CONTENT', `Unsupported content type: ${type.split(';')[0]}.`);

    let text = decode(res.body, type);
    if (isText) text = `<!doctype html><html><body><pre>${escapeHtml(text)}</pre></body></html>`;
    if (isHtml && res.redirects.length && !SIGN_IN_PATH.test(target.pathname) && isSignInPage(res.finalUrl, text)) {
      throw new FetchError('AUTH_REQUIRED', 'The website sent PULSE to a sign-in page instead of this page.', false, res.status);
    }
    const base = { finalUrl: res.finalUrl, status: res.status, contentType: res.contentType };
    if (!isText && (rendering === 'always' || (rendering === 'auto' && this.renderer && needsRendering(text)))) {
      if (!this.renderer) throw new FetchError('RENDER_UNAVAILABLE', 'Browser rendering is turned off on this server.');
      try {
        const html = await this.renderer.render(res.finalUrl, res);
        return { ...base, html, bytes: Buffer.byteLength(html), rendered: true };
      } catch (err) {
        // Falling back to the empty shell would look like "everything was removed", so report the failure.
        // Only a server without any browser keeps the plain HTML in automatic mode.
        if (rendering === 'always' || !(err instanceof FetchError && err.code === 'RENDER_UNAVAILABLE')) throw err;
      }
    }
    return { ...base, html: text, bytes: res.body.length, rendered: false };
  }

  private async politeness(host: string) {
    const last = this.lastHit.get(host) ?? 0;
    const wait = last + this.opts.perHostDelayMs - Date.now();
    this.lastHit.set(host, Math.max(Date.now(), last + this.opts.perHostDelayMs));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  private async robots(target: URL): Promise<RobotsRules> {
    const origin = target.origin;
    const cached = this.robotsCache.get(origin);
    if (cached && cached.expires > Date.now()) return cached.rules;
    let rules = RobotsRules.allowAll();
    try {
      const res = await safeFetch(`${origin}/robots.txt`, { ...this.opts, maxBytes: 512 * 1024, accept: 'text/plain' });
      if (res.status >= 200 && res.status < 300) rules = RobotsRules.parse(res.body.toString('utf8'), 'pulsebot');
      // 4xx: no robots file → allowed. 5xx: treat as temporarily allowed (RFC 9309 says disallow; we
      // retry the page later anyway because 5xx on the page itself is retryable).
    } catch (err) {
      if (err instanceof FetchError && err.code === 'BLOCKED_TARGET') throw err;
    }
    this.robotsCache.set(origin, { rules, expires: Date.now() + 60 * 60 * 1000 });
    return rules;
  }
}

/** Minimal RFC 9309 robots.txt matcher (groups, Allow/Disallow, * and $ wildcards, longest match wins). */
export class RobotsRules {
  private constructor(private readonly rules: Array<{ allow: boolean; matches: (path: string) => boolean; length: number }>) {}

  static allowAll() {
    return new RobotsRules([]);
  }

  static parse(text: string, agent: string): RobotsRules {
    type Group = { agents: string[]; rules: Array<{ allow: boolean; path: string }> };
    const groups: Group[] = [];
    let current: Group | null = null;
    let lastWasAgent = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*/, '').trim();
      const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const value = m[2]!.trim();
      if (key === 'user-agent') {
        if (!current || !lastWasAgent) {
          current = { agents: [], rules: [] };
          groups.push(current);
        }
        current.agents.push(value.toLowerCase());
        lastWasAgent = true;
      } else if ((key === 'allow' || key === 'disallow') && current) {
        if (value) current.rules.push({ allow: key === 'allow', path: value });
        lastWasAgent = false;
      } else lastWasAgent = false;
    }
    const specific = groups.filter((g) => g.agents.some((a) => a && a !== '*' && agent.toLowerCase().includes(a)));
    const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes('*'));
    const rules = chosen.flatMap((g) => g.rules).map((r) => ({ allow: r.allow, matches: robotsMatcher(r.path), length: r.path.length }));
    return new RobotsRules(rules);
  }

  isAllowed(path: string): boolean {
    let best: { allow: boolean; length: number } | null = null;
    for (const r of this.rules) {
      if (r.matches(path) && (!best || r.length > best.length || (r.length === best.length && r.allow))) best = r;
    }
    return best ? best.allow : true;
  }
}

/**
 * Matches literally between the wildcards, left to right. A regular expression built from a rule with many wildcards
 * could take practically forever, and the rules come from the website.
 */
function robotsMatcher(rule: string): (path: string) => boolean {
  const anchored = rule.endsWith('$');
  const [start = '', ...parts] = (anchored ? rule.slice(0, -1) : rule).split('*');
  const end = anchored ? parts.pop() : undefined;
  return (path) => {
    if (!path.startsWith(start)) return false;
    if (anchored && end === undefined) return path === start;
    let at = start.length;
    for (const part of parts) {
      const found = path.indexOf(part, at);
      if (found < 0) return false;
      at = found + part.length;
    }
    return end === undefined || (path.length - end.length >= at && path.endsWith(end));
  };
}

const SIGN_IN_PATH = /(?:^|[/._-])(?:log-?in|log-?on|sign-?in|sso|auth(?:enticate|entication|orize)?)(?:$|[/._-])/i;

/** A page whose address and content both say "sign in first". */
function isSignInPage(url: string, html: string): boolean {
  const { pathname, hostname } = new URL(url);
  return (SIGN_IN_PATH.test(pathname) || /^(?:login|signin|sso|auth|accounts?|id)\./i.test(hostname)) && /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html);
}

function decode(body: Buffer, contentType: string): string {
  const fromHeader = contentType.match(/charset=([\w-]+)/i)?.[1];
  const head = body.subarray(0, 2048).toString('latin1');
  const fromMeta = head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
  const charset = (fromHeader ?? fromMeta ?? 'utf-8').toLowerCase();
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

function escapeHtml(s: string) {
  return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
}
