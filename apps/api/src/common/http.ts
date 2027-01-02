/** HTTP helpers: errors, validation, auth context and guards. */
import {
  ArgumentsHost,
  Catch,
  createParamDecorator,
  ExceptionFilter,
  ExecutionContext,
  HttpException,
  HttpStatus,
  type PipeTransform,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { ZodTypeAny, z } from 'zod';
import { Logger } from './logger.js';

export class AppError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super({ error: { code, message, details } }, status);
  }
}

export const notFound = (what = 'Resource') => new AppError(HttpStatus.NOT_FOUND, 'NOT_FOUND', `${what} not found.`);
export const badRequest = (message: string, details?: unknown) => new AppError(HttpStatus.BAD_REQUEST, 'BAD_REQUEST', message, details);

/** Validates and parses a request body / query with a zod schema. */
export class ZodPipe<S extends ZodTypeAny> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}
  transform(value: unknown): z.infer<S> {
    const r = this.schema.safeParse(value);
    if (!r.success) {
      throw new AppError(
        422,
        'VALIDATION_FAILED',
        'The request is invalid.',
        r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    return r.data;
  }
}

export interface AuthContext {
  userId: string;
  via: 'session' | 'api_key';
  sessionId?: string;
  scopes: string[];
}

export type AuthedRequest = Request & { auth?: AuthContext };

export const Auth = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthContext => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.auth) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in required.');
  return req.auth;
});

const log = new Logger('http');

/** Errors raised below the controllers (body parser, database) that the request itself caused. */
function clientError(err: unknown): { status: number; code: string; message: string } | null {
  const e = err as { type?: string; status?: number; code?: string } | null;
  if (e?.type === 'entity.too.large') return { status: 413, code: 'TOO_LARGE', message: 'The request is too large.' };
  if (e?.type && e.status && e.status >= 400 && e.status < 500) return { status: 400, code: 'BAD_REQUEST', message: 'The request body could not be read as JSON.' };
  // 22021 and 22P05: text PostgreSQL cannot store, such as a NUL character.
  if (e?.code === '22021' || e?.code === '22P05') return { status: 400, code: 'BAD_REQUEST', message: 'The request contains characters that cannot be stored.' };
  return null;
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request>();
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      // The framework's own errors also have an "error" field, but a plain string.
      if (typeof body === 'object' && body && typeof (body as { error?: unknown }).error === 'object') return res.status(status).json(body);
      const message = typeof body === 'string' ? body : ((body as { message?: string }).message ?? exception.message);
      return res.status(status).json({ error: { code: status === 404 ? 'NOT_FOUND' : status === 400 ? 'BAD_REQUEST' : status === 413 ? 'TOO_LARGE' : 'HTTP_ERROR', message: String(message) } });
    }
    const known = clientError(exception);
    if (known) return res.status(known.status).json({ error: { code: known.code, message: known.message } });
    log.error('unhandled error', { path: req.path, method: req.method, err: (exception as Error)?.stack ?? String(exception) });
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
  }
}

export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

/** Fixed-window in-memory rate limiter. Use a shared store (Redis) when running multiple API replicas. */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}
  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      if (this.hits.size > 50_000) this.sweep(now);
      return { allowed: true, retryAfterSec: 0 };
    }
    entry.count++;
    return { allowed: entry.count <= this.limit, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  private sweep(now: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}

export function enforceRate(limiter: RateLimiter, key: string) {
  const r = limiter.check(key);
  if (!r.allowed) throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${r.retryAfterSec}s.`);
}
