import bcrypt from 'bcryptjs';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb, migrate, isEmpty, q } from './db/index.js';
import { seed } from './db/seed.js';

const config = loadConfig();
const db = openDb(config.dbPath, { databaseUrl: config.databaseUrl });

// A sleeping free-tier database should not crash the boot: retry for a while, then fail loudly.
async function migrateWithRetry(attempts = 12, waitMs = 5000) {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      migrate(db);
      return;
    } catch (err) {
      const last = i === attempts;
      console.error(`[db] migration attempt ${i}/${attempts} failed: ${err.message}${last ? '' : ' — retrying'}`);
      if (last) throw err;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}
await migrateWithRetry();

if (config.seedOnStart && isEmpty(db)) {
  await seed(db, { password: config.seedPassword, providerPassword: config.seedProviderPassword });
  console.log('[seed] Demo data and the demo accounts were created.');
}

if (!config.sessionSecret) {
  console.warn('[warning] SESSION_SECRET is not set. Set it before any real use.');
}

const demoEmails = ['admin@demo.local', 'approvals@demo.local', 'claims@demo.local', 'member@demo.local',
  'hospital@demo.local', 'doctor.ortho@demo.local', 'doctor.internal@demo.local'];
const stillDefault = q
  .all(db, `SELECT email, password_hash FROM users WHERE email IN (${demoEmails.map(() => '?').join(',')})`, ...demoEmails)
  .filter((u) => bcrypt.compareSync(config.seedPassword, u.password_hash)
    || bcrypt.compareSync(config.seedProviderPassword, u.password_hash))
  .map((u) => u.email);
if (stillDefault.length) {
  console.warn(`[warning] ${stillDefault.length} demo account(s) still use the default password (${stillDefault.join(', ')}).`);
}

const app = createApp({ db, config });
const server = app.listen(config.port, () => {
  console.log(`Elaraby Healthcare (pilot) listening on port ${config.port}`);
  console.log(`Database: ${db.driver === 'pg' ? 'Postgres (DATABASE_URL)' : config.dbPath}`);
});

const shutdown = (sig) => {
  console.log(`[${sig}] shutting down...`);
  server.close(() => { try { db.close(); } catch { /* ignore */ } process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
};
// Safety net: a stray rejection is logged, not allowed to take the platform down.
process.on('unhandledRejection', (err) => { console.error('[unhandledRejection]', err); });
process.on('uncaughtException', (err) => { console.error('[uncaughtException]', err); });

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
