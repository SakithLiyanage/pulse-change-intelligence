/**
 * SSRF-hardened HTTP client for fetching monitored pages.
 *
 * - Only http/https, no credentials in the URL, limited ports.
 * - Every DNS answer is checked against private, loopback, link-local, metadata and other reserved
 *   ranges *at connection time* (custom `lookup`), which also defeats DNS rebinding between check
 *   and use. IP-literal hosts are checked directly.
 * - Redirects are followed manually and every hop is re-validated.
 * - Response bodies are capped after decompression (zip-bomb safe) and requests time out.
 */
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';

export class FetchError extends Error {
  constructor(
    readonly code:
      | 'INVALID_URL'
      | 'BLOCKED_TARGET'
      | 'DNS_FAILED'
      | 'TIMEOUT'
      | 'TOO_LARGE'
      | 'TOO_MANY_REDIRECTS'
      | 'NETWORK'
      | 'HTTP_ERROR'
      | 'AUTH_REQUIRED'
      | 'EMPTY_PAGE'
      | 'UNSUPPORTED_CONTENT'
      | 'ROBOTS_DISALLOWED'
      | 'RENDER_FAILED'
      | 'RENDER_UNAVAILABLE',
    message: string,
    readonly retryable = false,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

export interface SafeFetchOptions {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  userAgent: string;
  /** Development only. Cloud metadata addresses are blocked regardless. */
  allowPrivateNetwork?: boolean;
  /** Override DNS resolution (tests). */
  resolver?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  accept?: string;
  /** Request method, body and extra headers (webhooks, scripts of rendered pages). */
  method?: 'GET' | 'POST';
  body?: string | Buffer;
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  status: number;
  finalUrl: string;
  contentType: string | null;
  body: Buffer;
  redirects: string[];
}

const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443']);

/* ----------------------------------------------------------------------- address checks */

const ALWAYS_BLOCKED = new net.BlockList();
ALWAYS_BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local incl. 169.254.169.254 metadata
ALWAYS_BLOCKED.addAddress('100.100.100.200', 'ipv4'); // Alibaba metadata
ALWAYS_BLOCKED.addSubnet('fe80::', 10, 'ipv6');
ALWAYS_BLOCKED.addAddress('fd00:ec2::254', 'ipv6'); // AWS IPv6 metadata
ALWAYS_BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4');
ALWAYS_BLOCKED.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
ALWAYS_BLOCKED.addSubnet('240.0.0.0', 4, 'ipv4'); // reserved + broadcast
ALWAYS_BLOCKED.addSubnet('ff00::', 8, 'ipv6');
ALWAYS_BLOCKED.addAddress('::', 'ipv6');

const PRIVATE = new net.BlockList();
for (const [a, p] of [
  ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24],
] as const) PRIVATE.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 96] /* loopback and IPv4-compatible */, ['fc00::', 7], ['2001:db8::', 32], ['100::', 64], ['2001::', 32], ['2002::', 16], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
] as const) PRIVATE.addSubnet(a, p, 'ipv6');

/** Extract an embedded IPv4 address from IPv4-mapped / compatible IPv6 (::ffff:a.b.c.d, ::ffff:7f00:1). */
function embeddedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  const dotted = lower.match(/^(?:0*:)*(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/) ?? lower.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted?.[1]) return dotted[1];
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex?.[1] && hex[2]) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

export type AddressVerdict = 'public' | 'private' | 'forbidden';

export function classifyAddress(address: string): AddressVerdict {
  const family = net.isIP(address);
  if (family === 0) return 'forbidden';
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4) return classifyAddress(v4);
    if (ALWAYS_BLOCKED.check(address, 'ipv6')) return 'forbidden';
    if (PRIVATE.check(address, 'ipv6')) return 'private';
    return 'public';
  }
  if (ALWAYS_BLOCKED.check(address, 'ipv4')) return 'forbidden';
  if (PRIVATE.check(address, 'ipv4')) return 'private';
  return 'public';
}

function assertAddressAllowed(address: string, allowPrivate: boolean) {
  const verdict = classifyAddress(address);
  if (verdict === 'forbidden' || (verdict === 'private' && !allowPrivate)) {
    throw new FetchError('BLOCKED_TARGET', 'This address is on a private or reserved network and cannot be monitored.');
  }
}

/* --------------------------------------------------------------------------- URL checks */

/** Validate a URL for monitoring. Throws FetchError('INVALID_URL' | 'BLOCKED_TARGET'). */
export function validateTargetUrl(raw: string, allowPrivate = false): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchError('INVALID_URL', 'That is not a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchError('INVALID_URL', 'Only http and https URLs can be monitored.');
  if (url.username || url.password) throw new FetchError('INVALID_URL', 'URLs with embedded credentials are not allowed.');
  if (!ALLOWED_PORTS.has(url.port) && !allowPrivate) throw new FetchError('BLOCKED_TARGET', `Port ${url.port} is not allowed.`);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new FetchError('INVALID_URL', 'The URL has no host.');
  if (net.isIP(host)) assertAddressAllowed(host, allowPrivate);
  else {
    if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.'))) {
      throw new FetchError('BLOCKED_TARGET', 'Local and internal host names cannot be monitored.');
    }
    if (host === 'metadata.google.internal' || host === 'metadata') throw new FetchError('BLOCKED_TARGET', 'Cloud metadata endpoints cannot be monitored.');
  }
  return url;
}

/* ------------------------------------------------------------------------------- fetch */

const defaultResolver = async (hostname: string) => dns.promises.lookup(hostname, { all: true, verbatim: true });

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const redirects: string[] = [];
  let current = rawUrl;
  const deadline = Date.now() + opts.timeoutMs;

  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    const url = validateTargetUrl(current, opts.allowPrivateNetwork);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new FetchError('TIMEOUT', 'The website took too long to respond.', true);
    const res = await requestOnce(url, opts, remaining);
    if (res.status >= 300 && res.status < 400 && res.location) {
      res.stream.destroy();
      let next: URL;
      try {
        next = new URL(res.location, url);
      } catch {
        throw new FetchError('INVALID_URL', 'The website redirected to an invalid URL.');
      }
      redirects.push(next.toString());
      current = next.toString();
      continue;
    }
    const body = await readCapped(res.stream, res.encoding, opts.maxBytes, deadline);
    return { status: res.status, finalUrl: url.toString(), contentType: res.contentType, body, redirects };
  }
  throw new FetchError('TOO_MANY_REDIRECTS', 'The website redirected too many times.');
}

interface RawResponse {
  status: number;
  location: string | null;
  contentType: string | null;
  encoding: string | null;
  stream: Readable & { destroy(): void };
}

function requestOnce(url: URL, opts: SafeFetchOptions, timeoutMs: number): Promise<RawResponse> {
  const resolver = opts.resolver ?? defaultResolver;
  const allowPrivate = Boolean(opts.allowPrivateNetwork);

  const lookup: net.LookupFunction = (hostname, options, callback) => {
    const host = hostname.replace(/^\[|\]$/g, '');
    const pending = net.isIP(host) ? Promise.resolve([{ address: host, family: net.isIP(host) }]) : resolver(host);
    pending
      .then((addresses) => {
        if (!addresses.length) throw new FetchError('DNS_FAILED', `Could not resolve ${host}.`, true);
        // Reject if *any* answer is non-public, so a mixed answer cannot be used to reach internal hosts.
        for (const a of addresses) assertAddressAllowed(a.address, allowPrivate);
        if ((options as dns.LookupOptions).all) (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      })
      .catch((err: unknown) => {
        const e = err instanceof FetchError ? err : new FetchError('DNS_FAILED', `Could not resolve ${host}.`, true);
        callback(e as NodeJS.ErrnoException, '', 0);
      });
  };

  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      {
        method: opts.method ?? 'GET',
        lookup,
        agent: false,
        timeout: timeoutMs,
        headers: {
          'user-agent': opts.userAgent,
          accept: opts.accept ?? 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en;q=0.9,*;q=0.5',
          ...opts.headers,
          ...(opts.body !== undefined ? { 'content-length': String(Buffer.byteLength(opts.body)) } : {}),
        },
      },
      (res) => {
        resolve({
          status: res.statusCode ?? 0,
          location: (res.headers.location as string | undefined) ?? null,
          contentType: (res.headers['content-type'] as string | undefined) ?? null,
          encoding: (res.headers['content-encoding'] as string | undefined) ?? null,
          stream: res,
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new FetchError('TIMEOUT', 'The website took too long to respond.', true)), timeoutMs);
    req.on('timeout', () => req.destroy(new FetchError('TIMEOUT', 'The website took too long to respond.', true)));
    req.on('error', (err) => {
      clearTimeout(timer);
      if (err instanceof FetchError) return reject(err);
      const cause = (err as NodeJS.ErrnoException & { cause?: unknown }).cause;
      if (cause instanceof FetchError) return reject(cause);
      reject(new FetchError('NETWORK', `Could not connect: ${(err as NodeJS.ErrnoException).code ?? err.message}`, true));
    });
    req.on('response', () => clearTimeout(timer));
    req.end(opts.body);
  });
}

function readCapped(stream: Readable, encoding: string | null, maxBytes: number, deadline: number): Promise<Buffer> {
  let source: Readable = stream;
  const enc = (encoding ?? '').toLowerCase().trim();
  if (enc === 'gzip' || enc === 'x-gzip') source = stream.pipe(zlib.createGunzip());
  else if (enc === 'deflate') source = stream.pipe(zlib.createInflate());
  else if (enc === 'br') source = stream.pipe(zlib.createBrotliDecompress());

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => fail(new FetchError('TIMEOUT', 'The website took too long to send its content.', true)), Math.max(1, deadline - Date.now()));
    const fail = (err: Error) => {
      clearTimeout(timer);
      stream.destroy();
      source.destroy();
      reject(err);
    };
    source.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) return fail(new FetchError('TOO_LARGE', `The page is larger than ${Math.round(maxBytes / 1024)} KB.`));
      chunks.push(chunk);
    });
    source.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    // A connection that drops mid-download does not reach the decompressor, which would wait for more until the timeout.
    if (source !== stream) stream.on('error', (e) => fail(new FetchError('NETWORK', `Failed while reading the page: ${e.message}`, true)));
    source.on('error', (e) => fail(e instanceof FetchError ? e : new FetchError('NETWORK', `Failed while reading the page: ${e.message}`, true)));
  });
}
