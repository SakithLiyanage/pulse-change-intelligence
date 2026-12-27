import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  profileSchema,
  registerSchema,
  resetPasswordSchema,
  tokenSchema,
  type CapabilitiesDto,
  type LoginInput,
  type RegisterInput,
} from '@pulse/shared';
import { EMAIL_SENDER, type EmailSender } from '../pipeline/notifier.js';
import { isUuid } from '../monitors/monitors.service.js';
import { AuthService, SESSION_COOKIE } from '../auth/auth.service.js';
import { Public, SessionOnly } from '../auth/auth.guard.js';
import { Auth, clientIp, enforceRate, notFound, RateLimiter, ZodPipe, type AuthContext } from '../common/http.js';
import { CONFIG, type AppConfig } from '../config.js';

const loginLimiter = new RateLimiter(10, 15 * 60_000);
const registerLimiter = new RateLimiter(5, 60 * 60_000);
const mailLimiter = new RateLimiter(5, 60 * 60_000);
const passwordLimiter = new RateLimiter(10, 15 * 60_000);

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
  ) {}

  private setCookie(res: Response, token: string, expires: Date) {
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.NODE_ENV === 'production',
      expires,
      path: '/',
    });
  }

  @Public()
  @Post('register')
  async register(@Body(new ZodPipe(registerSchema)) body: RegisterInput, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    enforceRate(registerLimiter, clientIp(req));
    const s = await this.auth.register(body, { ip: clientIp(req), userAgent: req.headers['user-agent'] });
    this.setCookie(res, s.token, s.expires);
    return { user: s.user };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body(new ZodPipe(loginSchema)) body: LoginInput, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    enforceRate(loginLimiter, `${clientIp(req)}|${body.email}`);
    const s = await this.auth.login(body, { ip: clientIp(req), userAgent: req.headers['user-agent'] });
    this.setCookie(res, s.token, s.expires);
    return { user: s.user };
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Auth() auth: AuthContext, @Res({ passthrough: true }) res: Response) {
    if (auth.sessionId) await this.auth.logout(auth.sessionId);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  }

  @Public()
  @Get('capabilities')
  capabilities(): CapabilitiesDto {
    return { email: this.email.enabled, ai: Boolean(this.config.AI_BASE_URL && this.config.AI_MODEL), browserRendering: this.config.BROWSER_RENDERING };
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(200)
  async forgot(@Body(new ZodPipe(forgotPasswordSchema)) body: { email: string }, @Req() req: Request) {
    enforceRate(mailLimiter, clientIp(req));
    enforceRate(mailLimiter, body.email);
    await this.auth.forgotPassword(body.email, { ip: clientIp(req) });
    return { ok: true };
  }

  @Public()
  @Post('reset-password')
  @HttpCode(200)
  async reset(@Body(new ZodPipe(resetPasswordSchema)) body: z.infer<typeof resetPasswordSchema>, @Req() req: Request) {
    enforceRate(passwordLimiter, clientIp(req));
    await this.auth.resetPassword(body.token, body.password, { ip: clientIp(req) });
    return { ok: true };
  }

  @Public()
  @Post('verify-email')
  @HttpCode(200)
  async verify(@Body(new ZodPipe(tokenSchema)) body: { token: string }, @Req() req: Request) {
    enforceRate(passwordLimiter, clientIp(req));
    await this.auth.verifyEmail(body.token);
    return { ok: true };
  }

  @Post('resend-verification')
  @HttpCode(200)
  @SessionOnly()
  async resend(@Auth() auth: AuthContext) {
    enforceRate(mailLimiter, auth.userId);
    await this.auth.resendVerification(auth.userId);
    return { ok: true };
  }

  @Post('change-password')
  @HttpCode(200)
  @SessionOnly()
  async changePassword(@Auth() auth: AuthContext, @Body(new ZodPipe(changePasswordSchema)) body: z.infer<typeof changePasswordSchema>, @Req() req: Request) {
    enforceRate(passwordLimiter, auth.userId);
    await this.auth.changePassword(auth.userId, auth.sessionId, body.currentPassword, body.newPassword, { ip: clientIp(req) });
    return { ok: true };
  }

  @Patch('me')
  @SessionOnly()
  async updateMe(@Auth() auth: AuthContext, @Body(new ZodPipe(profileSchema)) body: { displayName: string }) {
    return { user: await this.auth.updateProfile(auth.userId, body.displayName) };
  }

  @Get('sessions')
  @SessionOnly()
  sessions(@Auth() auth: AuthContext) {
    return this.auth.sessions(auth.userId, auth.sessionId);
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  @SessionOnly()
  async revokeSession(@Auth() auth: AuthContext, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Session');
    await this.auth.revokeSession(auth.userId, id);
  }

  @Get('me')
  async me(@Auth() auth: AuthContext) {
    return { user: await this.auth.me(auth.userId) };
  }
}
