import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { LoginInput, RegisterInput, SessionDto, UserDto } from '@pulse/shared';
import { DB, isUniqueViolation, type Db, type Queryable } from '../database/db.js';
import { CONFIG, type AppConfig } from '../config.js';
import { AppError, notFound, type AuthContext } from '../common/http.js';
import { audit } from '../common/activity.js';
import { EMAIL_SENDER, type EmailSender } from '../pipeline/notifier.js';
import { queueAccountEmail } from '../pipeline/mailer.js';
import { DUMMY_PASSWORD_HASH, hashPassword, randomToken, sha256, verifyPassword } from './crypto.js';

export const SESSION_COOKIE = 'pulse_session';

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  created_at: string | Date;
  interests: string[] | null;
  onboarding_completed_at: string | null;
  email_verified_at: string | null;
}

export function toUserDto(u: UserRow): UserDto {
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    createdAt: new Date(u.created_at).toISOString(),
    emailVerified: Boolean(u.email_verified_at),
    onboardingCompleted: Boolean(u.onboarding_completed_at),
    interests: u.interests ?? [],
  };
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
  ) {}

  async register(input: RegisterInput, meta: { ip: string; userAgent?: string }) {
    const exists = await this.db.query(`SELECT 1 FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL`, [input.email]);
    const taken = () => new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists.');
    if (exists.length) throw taken();
    const id = randomUUID();
    const hash = await hashPassword(input.password);
    await this.db.tx(async (q) => {
      await q.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ($1,$2,$3,$4)`, [id, input.email, hash, input.displayName]);
      await q.query(`INSERT INTO user_settings (user_id) VALUES ($1)`, [id]);
      await q.query(`INSERT INTO notification_preferences (user_id) VALUES ($1)`, [id]);
      if (this.email.enabled) await queueAccountEmail(q, 'verify', id);
      await audit(q, { userId: id, action: 'auth.register', ip: meta.ip, userAgent: meta.userAgent });
    }).catch((err) => {
      // Two requests can pass the check above together; the unique index lets only one of them in.
      throw isUniqueViolation(err) ? taken() : err;
    });
    return this.createSession(id, meta);
  }

  async login(input: LoginInput, meta: { ip: string; userAgent?: string }) {
    const rows = await this.db.query<UserRow>(`SELECT * FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL`, [input.email]);
    const user = rows[0];
    const ok = await verifyPassword(input.password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!user || !ok) {
      await audit(this.db, { userId: user?.id ?? null, action: 'auth.login_failed', ip: meta.ip, userAgent: meta.userAgent });
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    await audit(this.db, { userId: user.id, action: 'auth.login', ip: meta.ip, userAgent: meta.userAgent });
    return this.createSession(user.id, meta);
  }

  private async createSession(userId: string, meta: { ip: string; userAgent?: string }) {
    const token = randomToken(32);
    const expires = new Date(Date.now() + this.config.SESSION_TTL_DAYS * 86_400_000);
    await this.db.query(`INSERT INTO sessions (id, user_id, token_hash, user_agent, ip, expires_at) VALUES ($1,$2,$3,$4,$5,$6)`, [
      randomUUID(),
      userId,
      sha256(token),
      meta.userAgent?.slice(0, 300) ?? null,
      meta.ip,
      expires.toISOString(),
    ]);
    return { token, expires, user: await this.me(userId) };
  }

  /** Never reveals whether the address has an account. */
  async forgotPassword(email: string, meta: { ip: string }) {
    if (!this.email.enabled) throw new AppError(503, 'EMAIL_UNAVAILABLE', 'This server cannot send email. Ask its administrator to reset your password.');
    const [user] = await this.db.query<{ id: string }>(`SELECT id FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL`, [email]);
    if (!user) return;
    await queueAccountEmail(this.db, 'reset', user.id);
    await audit(this.db, { userId: user.id, action: 'auth.reset_requested', ip: meta.ip });
  }

  async resendVerification(userId: string) {
    if (!this.email.enabled) throw new AppError(503, 'EMAIL_UNAVAILABLE', 'This server cannot send email.');
    await queueAccountEmail(this.db, 'verify', userId);
  }

  async verifyEmail(token: string) {
    await this.db.tx(async (q) => {
      const userId = await this.useToken(q, 'verify', token);
      await q.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`, [userId]);
      await audit(q, { userId, action: 'auth.email_verified' });
    });
  }

  /** Signs every device out: whoever knew the old password loses access. */
  async resetPassword(token: string, password: string, meta: { ip: string }) {
    const hash = await hashPassword(password);
    await this.db.tx(async (q) => {
      const userId = await this.useToken(q, 'reset', token);
      await q.query(`UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`, [userId, hash]);
      await q.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND kind = 'reset' AND used_at IS NULL`, [userId]);
      await q.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
      await audit(q, { userId, action: 'auth.password_reset', ip: meta.ip });
    });
  }

  private async useToken(q: Queryable, kind: 'verify' | 'reset', token: string): Promise<string> {
    const [t] = await q.query<{ user_id: string }>(
      `UPDATE auth_tokens SET used_at = now() WHERE token_hash = $1 AND kind = $2 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [sha256(token), kind],
    );
    if (!t) throw new AppError(410, 'LINK_EXPIRED', 'This link has expired or was already used. Request a new one.');
    return t.user_id;
  }

  /** Keeps the current session and signs every other device out. */
  async changePassword(userId: string, sessionId: string | undefined, current: string, next: string, meta: { ip: string }) {
    const [user] = await this.db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [userId]);
    if (!user || !(await verifyPassword(current, user.password_hash))) throw new AppError(403, 'INVALID_CREDENTIALS', 'Your current password is incorrect.');
    const hash = await hashPassword(next);
    await this.db.tx(async (q) => {
      await q.query(`UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1`, [userId, hash]);
      await q.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id IS DISTINCT FROM $2::uuid AND revoked_at IS NULL`, [userId, sessionId ?? null]);
      await audit(q, { userId, action: 'auth.password_changed', ip: meta.ip });
    });
  }

  async updateProfile(userId: string, displayName: string) {
    await this.db.query(`UPDATE users SET display_name = $2, updated_at = now() WHERE id = $1`, [userId, displayName]);
    return this.me(userId);
  }

  async sessions(userId: string, currentId?: string): Promise<SessionDto[]> {
    const rows = await this.db.query<{ id: string; user_agent: string | null; created_at: string | Date; last_seen_at: string | Date }>(
      `SELECT id, user_agent, created_at, last_seen_at FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC LIMIT 50`,
      [userId],
    );
    return rows.map((s) => ({
      id: s.id,
      userAgent: s.user_agent,
      createdAt: new Date(s.created_at).toISOString(),
      lastSeenAt: new Date(s.last_seen_at).toISOString(),
      current: s.id === currentId,
    }));
  }

  async revokeSession(userId: string, id: string) {
    const rows = await this.db.query(`UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id`, [id, userId]);
    if (!rows.length) throw notFound('Session');
  }

  async logout(sessionId: string) {
    await this.db.query(`UPDATE sessions SET revoked_at = now() WHERE id = $1`, [sessionId]);
  }

  async me(userId: string): Promise<UserDto> {
    const rows = await this.db.query<UserRow>(
      `SELECT u.*, s.interests, s.onboarding_completed_at FROM users u LEFT JOIN user_settings s ON s.user_id = u.id WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [userId],
    );
    if (!rows[0]) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in required.');
    return toUserDto(rows[0]);
  }

  async resolveSession(token: string): Promise<AuthContext | null> {
    const rows = await this.db.query<{ id: string; user_id: string; last_seen_at: string | Date }>(
      `SELECT s.id, s.user_id, s.last_seen_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.deleted_at IS NULL`,
      [sha256(token)],
    );
    const s = rows[0];
    if (!s) return null;
    if (Date.now() - new Date(s.last_seen_at).getTime() > 10 * 60_000) {
      await this.db.query(`UPDATE sessions SET last_seen_at = now() WHERE id = $1`, [s.id]);
    }
    return { userId: s.user_id, via: 'session', sessionId: s.id, scopes: ['*'] };
  }

  async resolveApiKey(key: string): Promise<AuthContext | null> {
    if (!/^pulse_[A-Za-z0-9_-]{20,}$/.test(key)) return null;
    const rows = await this.db.query<{ id: string; user_id: string; scopes: string[] }>(
      `SELECT k.id, k.user_id, k.scopes FROM api_keys k JOIN users u ON u.id = k.user_id
       WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND u.deleted_at IS NULL`,
      [sha256(key)],
    );
    const k = rows[0];
    if (!k) return null;
    await this.db.query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`, [k.id]);
    return { userId: k.user_id, via: 'api_key', scopes: k.scopes };
  }
}
