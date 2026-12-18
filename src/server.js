import bcrypt from 'bcryptjs';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb, migrate, isEmpty, q } from './db/index.js';
import { seed } from './db/seed.js';

const config = loadConfig();
const db = openDb(config.dbPath, { databaseUrl: config.databaseUrl });
migrate(db);

if (config.seedOnStart && isEmpty(db)) {
  await seed(db, { password: config.seedPassword, providerPassword: config.seedProviderPassword });
  console.log('[seed] تم إنشاء البيانات الوهمية وحسابات التجربة الأربعة.');
}

if (!config.sessionSecret) {
  console.warn('[تحذير] SESSION_SECRET غير مضبوط. اضبطه قبل أي استخدام حقيقي.');
}

const demoEmails = ['admin@demo.local', 'approvals@demo.local', 'claims@demo.local', 'member@demo.local',
  'hospital@demo.local', 'doctor.ortho@demo.local', 'doctor.internal@demo.local'];
const stillDefault = q
  .all(db, `SELECT email, password_hash FROM users WHERE email IN (${demoEmails.map(() => '?').join(',')})`, ...demoEmails)
  .filter((u) => bcrypt.compareSync(config.seedPassword, u.password_hash)
    || bcrypt.compareSync(config.seedProviderPassword, u.password_hash))
  .map((u) => u.email);
if (stillDefault.length) {
  console.warn(`[تحذير] ${stillDefault.length} حساب من حسابات التجربة لسه بكلمة المرور الافتراضية (${stillDefault.join(', ')}).`);
}

const app = createApp({ db, config });
const server = app.listen(config.port, () => {
  console.log(`منصة الرعاية الذاتية (تجريبية) شغالة على المنفذ ${config.port}`);
  console.log(`قاعدة البيانات: ${db.driver === 'pg' ? 'Postgres (DATABASE_URL)' : config.dbPath}`);
});

const shutdown = (sig) => {
  console.log(`[${sig}] جاري الإغلاق...`);
  server.close(() => { try { db.close(); } catch { /* ignore */ } process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
