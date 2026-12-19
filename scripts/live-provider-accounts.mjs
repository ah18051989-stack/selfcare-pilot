// تجهيز حسابات دخول للمعمل ومركز الأشعة (بيانات تجريبية) عشان يبعتوا مطالباتهم المجمعة بنفسهم.
import pg from 'pg';
import fs from 'fs';

const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

const template = (await db.query("SELECT * FROM users WHERE email = 'hospital@demo.local'")).rows[0];
console.log('template user:', template.id, template.role, template.provider_id, template.full_name);

const targets = (await db.query(
  `SELECT p.id, p.name, p.type FROM providers p WHERE p.type IN ('lab','scan') AND p.active = 1 ORDER BY p.id LIMIT 2`)).rows;
for (const p of targets) {
  const existing = (await db.query('SELECT id, email FROM users WHERE provider_id = $1', [p.id])).rows[0];
  if (existing) { console.log(`  ${p.name}: عنده حساب ${existing.email}`); continue; }
  const email = `${p.type}@demo.local`;
  const ins = await db.query(
    `INSERT INTO users (email, password_hash, full_name, role, provider_id, active, locale, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [email, template.password_hash, p.name, 'provider', p.id, 1, template.locale || 'ar', new Date().toISOString()]);
  console.log(`  ${p.name}: حساب جديد ${email} (id ${ins.rows[0].id})`);
}
const accounts = (await db.query(
  `SELECT p.id, p.name, p.type, u.email FROM providers p JOIN users u ON u.provider_id = p.id
   WHERE u.role = 'provider' AND p.type IN ('lab','hospital','scan') ORDER BY p.id`)).rows;
console.log('الحسابات دلوقتي:', accounts.map((a) => `${a.name}(${a.type}) ${a.email}`).join(' | '));
await db.end();
