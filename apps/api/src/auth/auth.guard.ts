/**
 * Global authentication + CSRF guard.
 *
 * - Browser sessions: opaque token in an HttpOnly SameSite=Lax cookie. Unsafe methods additionally
 *   require an Origin (or Referer) matching WEB_ORIGIN, which blocks cross-site request forgery.
 * - API keys: "Authorization: Bearer pulse_…" (extension, scripts). Not ambient, so no CSRF risk.
 *   Each route declares the scope it needs; sessions have every scope.
 */
import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService, SESSION_COOKIE } from './auth.service.js';
import { AppError, type AuthedRequest } from '../common/http.js';
import { CONFIG, type AppConfig } from '../config.js';

export const IS_PUBLIC = 'pulse:public';
export const SCOPE = 'pulse:scope';
export const SESSION_ONLY = 'pulse:session-only';

/** Route needs no authentication. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** API-key scope required for this route (sessions always pass). */
export const Scope = (scope: 'monitors:read' | 'monitors:write' | 'notifications:read') => SetMetadata(SCOPE, scope);
/** Route can only be used from a signed-in browser session (e.g. managing API keys, deleting the account). */
export const SessionOnly = () => SetMetadata(SESSION_ONLY, true);

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    try {
      out[k] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      /* malformed cookie value – ignore */
    }
  }
  return out;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const targets = [ctx.getHandler(), ctx.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets);

    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      const auth = await this.auth.resolveApiKey(header.slice(7).trim());
      if (!auth) throw new AppError(401, 'INVALID_API_KEY', 'The API key is invalid or revoked.');
      if (this.reflector.getAllAndOverride<boolean>(SESSION_ONLY, targets)) {
        throw new AppError(403, 'SESSION_REQUIRED', 'This action requires signing in to the dashboard.');
      }
      const scope = this.reflector.getAllAndOverride<string>(SCOPE, targets);
      if (!isPublic && !scope) throw new AppError(403, 'SCOPE_DENIED', 'API keys cannot use this endpoint.');
      if (scope && !auth.scopes.includes(scope)) throw new AppError(403, 'SCOPE_DENIED', `This API key lacks the "${scope}" scope.`);
      req.auth = auth;
      return true;
    }

    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) {
      const auth = await this.auth.resolveSession(token);
      if (auth) {
        if (!SAFE_METHODS.has(req.method)) this.assertSameOrigin(req);
        req.auth = auth;
        return true;
      }
    }
    if (isPublic) {
      if (!SAFE_METHODS.has(req.method)) this.assertSameOrigin(req);
      return true;
    }
    throw new AppError(401, 'UNAUTHENTICATED', 'Sign in required.');
  }

  private assertSameOrigin(req: AuthedRequest) {
    const origin = (req.headers.origin as string | undefined) ?? refererOrigin(req.headers.referer);
    const allowed = new URL(this.config.WEB_ORIGIN).origin;
    const self = `${req.protocol}://${req.headers.host}`;
    if (!origin || (origin !== allowed && origin !== self)) {
      throw new AppError(403, 'CSRF_REJECTED', 'Cross-site request rejected.');
    }
  }
}

function refererOrigin(ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  try {
    return new URL(ref).origin;
  } catch {
    return undefined;
  }
}
