import { loadConfig } from '../config.js';
import { loadDotEnv } from '../env.js';
import { createDb, migrate } from './db.js';

loadDotEnv();
const config = loadConfig();
const db = await createDb({ url: config.DATABASE_URL, dataDir: config.PULSE_DATA_DIR });
const ran = await migrate(db, (m) => console.log(m));
console.log(ran.length ? `Applied ${ran.length} migration(s).` : 'Database is up to date.');
await db.close();
