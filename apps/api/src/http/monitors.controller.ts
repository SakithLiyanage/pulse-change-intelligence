import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { bulkMonitorSchema, createMonitorSchema, updateMonitorSchema, type UpdateMonitorInput } from '@pulse/shared';
import { MonitorsService } from '../monitors/monitors.service.js';
import { Scope } from '../auth/auth.guard.js';
import { Auth, clientIp, ZodPipe, type AuthContext } from '../common/http.js';
import { ChangesService } from '../changes/changes.service.js';

const listQuery = z.object({
  q: z.string().max(200).optional(),
  status: z.string().max(20).optional(),
  type: z.string().max(20).optional(),
  collectionId: z.string().uuid().optional(),
  sort: z.enum(['created', 'name', 'last_changed', 'last_checked']).optional(),
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
});

@Controller('monitors')
export class MonitorsController {
  constructor(
    @Inject(MonitorsService) private readonly monitors: MonitorsService,
    @Inject(ChangesService) private readonly changes: ChangesService,
  ) {}

  @Get()
  @Scope('monitors:read')
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.monitors.list(auth.userId, q);
  }

  @Post()
  @Scope('monitors:write')
  create(@Auth() auth: AuthContext, @Body(new ZodPipe(createMonitorSchema)) body: z.infer<typeof createMonitorSchema>, @Req() req: Request) {
    return this.monitors.create(auth.userId, body, { ip: clientIp(req) });
  }

  @Post('bulk')
  @HttpCode(200)
  @Scope('monitors:write')
  bulk(@Auth() auth: AuthContext, @Body(new ZodPipe(bulkMonitorSchema)) body: z.infer<typeof bulkMonitorSchema>) {
    return this.monitors.bulk(auth.userId, body.ids, body.action);
  }

  @Get(':id')
  @Scope('monitors:read')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.monitors.get(auth.userId, id);
  }

  @Patch(':id')
  @Scope('monitors:write')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body(new ZodPipe(updateMonitorSchema)) body: UpdateMonitorInput) {
    return this.monitors.update(auth.userId, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @Scope('monitors:write')
  async remove(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    await this.monitors.remove(auth.userId, id, { ip: clientIp(req) });
  }

  @Post(':id/check')
  @HttpCode(202)
  @Scope('monitors:write')
  check(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.monitors.checkNow(auth.userId, id);
  }

  @Get(':id/checks')
  @Scope('monitors:read')
  checks(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.monitors.checkRuns(auth.userId, id);
  }

  @Get(':id/history')
  @Scope('monitors:read')
  history(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.monitors.valueHistory(auth.userId, id);
  }

  @Get(':id/changes')
  @Scope('monitors:read')
  async monitorChanges(@Auth() auth: AuthContext, @Param('id') id: string) {
    await this.monitors.getRow(auth.userId, id);
    return this.changes.list(auth.userId, { monitorId: id, limit: 100 });
  }
}
