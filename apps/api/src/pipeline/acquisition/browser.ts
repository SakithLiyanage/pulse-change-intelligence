/**
 * Renders JavaScript-heavy pages in headless Chromium.
 *
 * The page is untrusted code, so the browser gets no network of its own: every request is intercepted and
 * answered through safeFetch (same private-network rules as plain checks), and anything that would slip past
 * interception goes to a proxy address where nothing listens. No cookies, storage, downloads, service workers,
 * WebSockets or sub-frames; one fresh context per page.
 */
import type { Browser, BrowserContext, LaunchOptions, Route } from 'playwright-core';
import { Logger } from '../../common/logger.js';
import { FetchError, safeFetch, type SafeFetchOptions } from './safe-fetch.js';

export interface BrowserRendererOptions extends SafeFetchOptions {
  executablePath?: string;
  sandbox: boolean;
  maxPages?: number;
}

interface FirstResponse {
  status: number;
  contentType: string | null;
  body: Buffer;
}

const MAX_REQUESTS = 200;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const IDLE_CLOSE_MS = 60_000;
const SKIP_TYPES = new Set(['image', 'media', 'font', 'texttrack', 'eventsource', 'manifest', 'other']);
const DROP_HEADERS = /^(cookie|host|user-agent|content-length|connection|accept-encoding|proxy-.*|sec-.*|:.*)$/i;

export class BrowserRenderer {
  private readonly log = new Logger('browser');
  private browser: Promise<Browser> | null = null;
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private idle: NodeJS.Timeout | undefined;

  constructor(private readonly opts: BrowserRendererOptions) {}

  async render(url: string, first: FirstResponse): Promise<string> {
    // A finished page hands its slot directly to the next one waiting.
    if (this.active >= (this.opts.maxPages ?? 2)) await new Promise<void>((r) => this.waiting.push(r));
    else this.active++;
    clearTimeout(this.idle);
    let context: BrowserContext | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const browser = await this.launch();
      context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, userAgent: this.opts.userAgent, viewport: { width: 1280, height: 1600 } });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FetchError('TIMEOUT', 'The page took too long to render.', true)), this.opts.timeoutMs + 10_000);
      });
      return await Promise.race([this.load(context, url, first), deadline]);
    } catch (err) {
      if (err instanceof FetchError) throw err;
      throw new FetchError('RENDER_FAILED', `The page could not be rendered: ${(err as Error).message.split('\n')[0]!.slice(0, 160)}`, true);
    } finally {
      clearTimeout(timer);
      await context?.close().catch(() => undefined);
      const next = this.waiting.shift();
      if (next) next();
      else if (--this.active === 0) (this.idle = setTimeout(() => void this.close(), IDLE_CLOSE_MS)).unref();
    }
  }

  private async load(context: BrowserContext, url: string, first: FirstResponse): Promise<string> {
    const page = await context.newPage();
    context.on('page', (popup) => void popup.close().catch(() => undefined));
    await context.routeWebSocket(/.*/, (ws) => void ws.close());
    let requests = 0;
    let bytes = 0;
    let served = false;
    await context.route('**/*', async (route: Route) => {
      const req = route.request();
      try {
        const navigation = req.isNavigationRequest();
        const main = navigation && req.frame() === page.mainFrame();
        if (main && !served) {
          served = true; // already downloaded by the plain HTTP check
          return await route.fulfill({ status: first.status, contentType: first.contentType ?? 'text/html', body: first.body });
        }
        const method = req.method();
        const allowed = !SKIP_TYPES.has(req.resourceType()) && (main || !navigation) && (method === 'GET' || method === 'POST');
        if (!allowed || ++requests > MAX_REQUESTS || bytes > MAX_TOTAL_BYTES) return await route.abort('blockedbyclient');
        const headers = Object.fromEntries(Object.entries(req.headers()).filter(([k]) => !DROP_HEADERS.test(k)));
        const res = await safeFetch(req.url(), { ...this.opts, method, body: req.postDataBuffer() ?? undefined, headers });
        bytes += res.body.length;
        await route.fulfill({ status: res.status, contentType: res.contentType ?? 'application/octet-stream', body: res.body });
      } catch {
        await route.abort('failed').catch(() => undefined);
      }
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.opts.timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => undefined);
    const html = await page.content();
    if (Buffer.byteLength(html) > this.opts.maxBytes) throw new FetchError('TOO_LARGE', `The rendered page is larger than ${Math.round(this.opts.maxBytes / 1024)} KB.`);
    return html;
  }

  private launch(): Promise<Browser> {
    return (this.browser ??= this.start().catch((err) => {
      this.browser = null;
      throw err;
    }));
  }

  private async start(): Promise<Browser> {
    const { chromium } = await import('playwright-core');
    const base: LaunchOptions = {
      headless: true,
      chromiumSandbox: this.opts.sandbox,
      proxy: { server: 'http://127.0.0.1:1' },
      args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-background-networking', '--disable-component-update'],
    };
    const candidates: LaunchOptions[] = this.opts.executablePath ? [{ executablePath: this.opts.executablePath }] : [{}, { channel: 'chrome' }, { channel: 'msedge' }];
    let last: Error | undefined;
    for (const c of candidates) {
      try {
        const browser = await chromium.launch({ ...base, ...c });
        browser.on('disconnected', () => (this.browser = null));
        this.log.info('browser started', { version: browser.version() });
        return browser;
      } catch (err) {
        last = err as Error;
      }
    }
    this.log.warn('no usable browser', { err: last?.message.split('\n')[0] });
    throw new FetchError('RENDER_UNAVAILABLE', 'This page needs a browser to load, and the server has none. Install Chrome or run "npx playwright install chromium".');
  }

  async close() {
    clearTimeout(this.idle);
    const b = this.browser;
    this.browser = null;
    if (b) await b.then((x) => x.close()).catch(() => undefined);
  }
}

/** True when a page delivers scripts but almost no text, i.e. its content is built in the browser. */
export function needsRendering(html: string): boolean {
  const lower = html.toLowerCase();
  let textLength = 0;
  let scripts = false;
  let i = Math.max(0, lower.indexOf('<body'));
  while (i < html.length && textLength < 200) {
    const lt = html.indexOf('<', i);
    textLength += html.slice(i, lt < 0 ? undefined : lt).trim().length;
    if (lt < 0) break;
    const raw = /^<(script|style|noscript|template|svg)\b/.exec(lower.slice(lt, lt + 12))?.[1];
    if (raw === 'script') scripts = true;
    const end = raw ? lower.indexOf(`</${raw}`, lt) : lt;
    const gt = end < 0 ? -1 : html.indexOf('>', end);
    if (gt < 0) break;
    i = gt + 1;
  }
  return textLength < 200 && (scripts || lower.includes('<script'));
}
