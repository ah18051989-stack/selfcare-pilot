// حساب الأدمن الرئيسي: ahmed@demo.local بكل الصلاحيات (idempotent)
// التشغيل: DATABASE_URL=... node scripts/primary-admin.mjs --live
import bcrypt from 'bcryptjs';
import { openDb, migrate, q } from '../src/db/index.js';

const live = process.argv.includes('--live');
const EMAIL = 'ahmed@demo.local';
const PASSWORD = 'Pilot@12345';
const NAME = 'أحمد حسني';

const db = openDb(live ? 'live' : 'data/selfcare.db', live ? { driver: 'pg', databaseUrl: process.env.DATABASE_URL, reset: false } : { driver: 'sqlite' });
migrate(db);

const hash = await bcrypt.hash(PASSWORD, 10);
const existing = q.get(db, 'SELECT * FROM users WHERE email = ?', EMAIL);
const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
if (existing) {
  q.run(db, `UPDATE users SET full_name = ?, role = 'admin', password_hash = ?, permissions = NULL,
             provider_id = NULL, active = 1, locale = COALESCE(locale, 'ar'), updated_at = ? WHERE id = ?`,
    NAME, hash, now, existing.id);
  console.log(JSON.stringify({ action: 'updated', id: existing.id, previousRole: existing.role }));
} else {
  const res = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, provider_id, locale, created_at)
                         VALUES (?,?,?,'admin',NULL,NULL,'ar',?)`, EMAIL, hash, NAME, now);
  console.log(JSON.stringify({ action: 'created', id: res.lastId }));
}
const row = q.get(db, 'SELECT id, email, full_name, role, active FROM users WHERE email = ?', EMAIL);
console.log(JSON.stringify({ user: row, admins: q.get(db, "SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n }));
