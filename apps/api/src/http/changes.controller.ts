import { Body, Controller, Get, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { feedbackSchema } from '@pulse/shared';
import { ChangesService } from '../changes/changes.service.js';
import { Scope } from '../auth/auth.guard.js';
import { Auth, ZodPipe, type AuthContext } from '../common/http.js';

const listQuery = z.object({
  monitorId: z.string().uuid().optional(),
  level: z.enum(['informational', 'low', 'medium', 'high', 'critical']).optional(),
  q: z.string().trim().max(200).optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
  category: z.string().max(40).optional(),
  status: z.enum(['new', 'important', 'not_important', 'resolved', 'false_positive']).optional(),
  sort: z.enum(['recent', 'importance']).optional(),
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
});

@Controller('changes')
export class ChangesController {
  constructor(@Inject(ChangesService) private readonly changes: ChangesService) {}

  @Get()
  @Scope('monitors:read')
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.changes.list(auth.userId, q);
  }

  @Get(':id')
  @Scope('monitors:read')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.changes.get(auth.userId, id);
  }

  @Post(':id/feedback')
  @Scope('monitors:write')
  feedback(@Auth() auth: AuthContext, @Param('id') id: string, @Body(new ZodPipe(feedbackSchema)) body: z.infer<typeof feedbackSchema>) {
    return this.changes.feedback(auth.userId, id, body.verdict, body.note);
  }
}
