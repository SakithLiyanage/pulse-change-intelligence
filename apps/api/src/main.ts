import 'reflect-metadata';
import { loadConfig } from './config.js';
import { bootstrapDb, createApp } from './app.js';
import { Logger } from './common/logger.js';
import { loadDotEnv } from './env.js';

loadDotEnv();
const config = loadConfig();
Logger.level = config.LOG_LEVEL;
const log = new Logger('main');

if (config.ALLOW_PRIVATE_NETWORK_TARGETS) {
  log.warn('ALLOW_PRIVATE_NETWORK_TARGETS is enabled: localhost and private networks can be monitored. Never enable this in production.');
}

if (config.NODE_ENV === 'production' && config.PULSE_ROLE !== 'worker' && !(config.OPERATOR_NAME && config.CONTACT_EMAIL)) {
  log.warn('OPERATOR_NAME and CONTACT_EMAIL are not set: the privacy policy at /privacy does not say who runs this server.');
}

const db = await bootstrapDb(config);
const app = await createApp({ config, db });

if (config.PULSE_ROLE === 'worker') {
  await app.init();
  log.info('worker running (no HTTP listener)');
} else {
  // Development may allow private network targets, so do not offer that to the whole local network.
  const host = config.HOST ?? (config.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  await app.listen(config.PORT, host);
  log.info('PULSE API listening', { host, port: config.PORT, role: config.PULSE_ROLE, db: db.kind, ai: Boolean(config.AI_BASE_URL) });
}

const shutdown = async (signal: string) => {
  log.info('shutting down', { signal });
  await app.close();
  await db.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
