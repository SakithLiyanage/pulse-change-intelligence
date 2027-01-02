import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { CONFIG, type AppConfig } from '../config.js';
import { DB, type Db } from '../database/db.js';
import { Logger } from '../common/logger.js';
import { HttpAcquirer, type Acquirer } from './acquisition/acquirer.js';
import { BrowserRenderer } from './acquisition/browser.js';
import { AccountMailer } from './mailer.js';
import { DigestService } from './digests.js';
import { WebhookSender } from './webhooks.js';
import { AiService, OpenAiCompatibleProvider } from './ai.js';
import { BLOB_STORE, type BlobStore } from './blob-store.js';
import { CheckProcessor, MAX_AI_EXPLANATIONS } from './check-processor.js';
import { EMAIL_SENDER, NotificationDispatcher, type EmailSender } from './notifier.js';
import { Housekeeping } from './housekeeping.js';
import { Scheduler } from './scheduler.js';
import { Worker, type JobHandler } from './queue.js';

export const ACQUIRER = Symbol('ACQUIRER');

const fetchOptions = (c: AppConfig) => ({
  timeoutMs: c.FETCH_TIMEOUT_MS,
  maxBytes: c.FETCH_MAX_BYTES,
  maxRedirects: c.FETCH_MAX_REDIRECTS,
  userAgent: c.BOT_USER_AGENT,
  allowPrivateNetwork: c.ALLOW_PRIVATE_NETWORK_TARGETS,
});

export function createAcquirer(c: AppConfig): Acquirer {
  const base = fetchOptions(c);
  const renderer = c.BROWSER_RENDERING ? new BrowserRenderer({ ...base, executablePath: c.BROWSER_EXECUTABLE, sandbox: c.BROWSER_SANDBOX }) : null;
  return new HttpAcquirer({ ...base, respectRobots: c.RESPECT_ROBOTS_TXT, perHostDelayMs: c.FETCH_PER_HOST_DELAY_MS }, renderer);
}

export function createEmailSender(c: AppConfig): EmailSender {
  const log = new Logger('email');
  if (c.EMAIL_TRANSPORT === 'none') return { enabled: false, send: async () => Promise.reject(new Error('Email disabled')) };
  if (c.EMAIL_TRANSPORT === 'log') {
    return {
      enabled: true,
      send: async (m) => log.info('email (log transport)', { to: m.to.replace(/(^.).*(@.*$)/, '$1***$2'), subject: m.subject, text: m.text }),
    };
  }
  // Shorter than the email job's own limit, so a silent server is reported as what it is.
  const transport = nodemailer.createTransport({ url: c.SMTP_URL!, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 });
  return {
    enabled: true,
    send: async (m) => {
      await transport.sendMail({ from: c.EMAIL_FROM, ...m });
    },
  };
}

@Injectable()
export class PipelineService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('pipeline');
  readonly processor: CheckProcessor;
  readonly notifier: NotificationDispatcher;
  readonly scheduler: Scheduler;
  readonly checkWorker: Worker;
  readonly emailWorker: Worker;
  readonly webhookWorker: Worker;
  readonly ai: AiService;
  readonly digests: DigestService;
  readonly housekeeping: Housekeeping;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(BLOB_STORE) blobs: BlobStore,
    @Inject(ACQUIRER) private readonly acquirer: Acquirer,
    @Inject(EMAIL_SENDER) email: EmailSender,
  ) {
    const provider = config.AI_BASE_URL && config.AI_MODEL ? new OpenAiCompatibleProvider(config.AI_BASE_URL, config.AI_MODEL, config.AI_API_KEY) : null;
    this.ai = new AiService(db, provider, { timeoutMs: config.AI_TIMEOUT_MS, dailyLimitPerUser: config.AI_DAILY_REQUESTS_PER_USER });
    this.notifier = new NotificationDispatcher(db, email, config.WEB_ORIGIN);
    this.processor = new CheckProcessor(db, acquirer, blobs, this.ai, this.notifier);
    this.digests = new DigestService(db, this.ai, email, config.WEB_ORIGIN);
    this.housekeeping = new Housekeeping(db, blobs);
    this.scheduler = new Scheduler(db, config.SCHEDULER_INTERVAL_MS, async () => {
      await this.digests.tick();
      await this.housekeeping.tick();
    });
    const account = new AccountMailer(db, email, config.WEB_ORIGIN);
    const webhooks = new WebhookSender(db, fetchOptions(config), config.WEB_ORIGIN);
    const sendEmail: JobHandler = (job) => (job.payload.account ? account.handle(job) : job.payload.digestId ? this.digests.handleEmail(job) : this.notifier.handleEmail(job));
    const base = { pollMs: config.WORKER_POLL_MS, leaseSeconds: config.JOB_LEASE_SECONDS };
    // Slowest honest check: robots.txt, the page, the page again for a browser, rendering, then the AI requests.
    const checkTimeout = config.FETCH_TIMEOUT_MS * 5 + 30_000 + (provider ? config.AI_TIMEOUT_MS * (MAX_AI_EXPLANATIONS + 1) : 0);
    // A lease shorter than the time limit would let a second worker start a job that is still running.
    const checkLease = Math.max(config.JOB_LEASE_SECONDS, Math.ceil(checkTimeout / 1000) + 30);
    this.checkWorker = new Worker(db, 'check', this.processor.handle, { ...base, leaseSeconds: checkLease, concurrency: config.WORKER_CONCURRENCY, timeoutMs: checkTimeout });
    this.emailWorker = new Worker(db, 'email', sendEmail, { ...base, concurrency: 2, timeoutMs: 30_000 });
    this.webhookWorker = new Worker(db, 'webhook', webhooks.handle, { ...base, concurrency: 4, timeoutMs: 20_000 });
  }

  get role() {
    return this.config.PULSE_ROLE;
  }

  /** Tests drive the pipeline manually; set PULSE_ROLE=api to disable background loops. */
  onApplicationBootstrap() {
    if (this.config.PULSE_ROLE === 'api') return;
    this.scheduler.start();
    this.checkWorker.start();
    this.emailWorker.start();
    this.webhookWorker.start();
    this.log.info('scheduler and workers started', { role: this.config.PULSE_ROLE, concurrency: this.config.WORKER_CONCURRENCY });
  }

  async onApplicationShutdown() {
    await this.scheduler.stop();
    await Promise.all([this.checkWorker.stop(), this.emailWorker.stop(), this.webhookWorker.stop()]);
    await this.acquirer.close?.();
  }

  metrics() {
    return { check: this.checkWorker.metrics, email: this.emailWorker.metrics, webhook: this.webhookWorker.metrics };
  }
}
