import 'reflect-metadata';
import { Module, type DynamicModule, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import express from 'express';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG, type AppConfig } from './config.js';
import { createDb, DB, migrate, type Db } from './database/db.js';
import { ErrorFilter } from './common/http.js';
import { Logger } from './common/logger.js';
import { AuthService } from './auth/auth.service.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthController } from './http/auth.controller.js';
import { MonitorsController } from './http/monitors.controller.js';
import { ChangesController } from './http/changes.controller.js';
import { privacyPage } from './http/privacy.js';
import { ExtensionController, NotificationsController } from './http/notifications.controller.js';
import { WorkspaceController } from './http/workspace.controller.js';
import { MonitorsService } from './monitors/monitors.service.js';
import { ChangesService } from './changes/changes.service.js';
import { ACQUIRER, createAcquirer, createEmailSender, PipelineService } from './pipeline/pipeline.service.js';
import { BLOB_STORE, FsBlobStore, type BlobStore } from './pipeline/blob-store.js';
import type { Acquirer } from './pipeline/acquisition/acquirer.js';
import { EMAIL_SENDER, type EmailSender } from './pipeline/notifier.js';
import { InsightsController } from './http/insights.controller.js';
import { WebhooksController } from './http/webhooks.controller.js';

export interface AppDeps {
  config: AppConfig;
  db: Db;
  blobs?: BlobStore;
  acquirer?: Acquirer;
  email?: EmailSender;
}

@Module({})
class AppModule {
  static register(deps: Required<AppDeps>): DynamicModule {
    return {
      module: AppModule,
      controllers: [AuthController, MonitorsController, ChangesController, NotificationsController, ExtensionController, WorkspaceController, WebhooksController, InsightsController],
      providers: [
        { provide: CONFIG, useValue: deps.config },
        { provide: DB, useValue: deps.db },
        { provide: BLOB_STORE, useValue: deps.blobs },
        { provide: ACQUIRER, useValue: deps.acquirer },
        { provide: EMAIL_SENDER, useValue: deps.email },
        AuthService,
        MonitorsService,
        ChangesService,
        PipelineService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    };
  }
}

export async function createApp(deps: AppDeps): Promise<INestApplication> {
  const full: Required<AppDeps> = {
    config: deps.config,
    db: deps.db,
    blobs: deps.blobs ?? new FsBlobStore(join(deps.config.PULSE_DATA_DIR, 'blobs')),
    acquirer: deps.acquirer ?? createAcquirer(deps.config),
    email: deps.email ?? createEmailSender(deps.config),
  };
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(full), { logger: ['error', 'warn'], bodyParser: false });
  app.set('trust proxy', full.config.TRUST_PROXY.split(',').map((s) => s.trim()));
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );
  app.use('/api', express.json({ limit: '256kb' }));
  app.setGlobalPrefix('api/v1');
  app.use('/privacy', (_req: express.Request, res: express.Response) => res.type('html').send(privacyPage(full.config)));

  if (full.config.WEB_DIST_DIR) {
    const dist = resolve(full.config.WEB_DIST_DIR);
    if (existsSync(join(dist, 'index.html'))) {
      app.useStaticAssets(dist, { index: false, maxAge: '1h' });
      app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
        res.sendFile(join(dist, 'index.html'));
      });
    }
  }
  return app;
}

export async function bootstrapDb(config: AppConfig): Promise<Db> {
  const log = new Logger('db');
  const db = await createDb({ url: config.DATABASE_URL, dataDir: config.PULSE_DATA_DIR });
  const ran = await migrate(db, (m) => log.info(m));
  log.info('database ready', { kind: db.kind, migrationsApplied: ran.length });
  return db;
}
