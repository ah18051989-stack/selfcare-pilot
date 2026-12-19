// تحميل برنامج علاجي على الوثيقة اللايف بحدود المثال اللي المستخدم قالها
import pg from 'pg';
import fs from 'fs';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
const egp = (p) => (Number(p || 0) / 100).toFixed(2);

const policy = (await db.query('SELECT * FROM policies ORDER BY id LIMIT 1')).rows[0];
if (!policy) { console.log('مفيش وثيقة'); process.exit(0); }
let program = (await db.query('SELECT * FROM policy_programs WHERE policy_id = $1 ORDER BY id LIMIT 1', [policy.id])).rows[0];
if (!program) {
  program = (await db.query(`INSERT INTO policy_programs (policy_id, name, name_ar, annual_max_piasters, note, active, created_at, updated_at)
    VALUES ($1,'Gold','البرنامج الذهبي',25000000,'الحد الأقصى 250,000 والحدود الفرعية جواه',1,now()::text,now()::text) RETURNING *`, [policy.id])).rows[0];
}
const limits = [
  ['dental', 350000, 0], ['optical', 200000, 0], ['pregnancy_delivery', 2000000, 0],
  ['drugs', 0, 1000], ['radiology', 0, 2000], ['labs', 0, 2000],
  ['operations', 0, 0], ['hospitalization', 0, 0], ['chronic_drugs', 0, 0],
];
for (const [category, sub, bps] of limits) {
  await db.query(`INSERT INTO program_limits (program_id, category, sub_limit_piasters, copay_bps, created_at, updated_at)
    VALUES ($1,$2,$3,$4,now()::text,now()::text)
    ON CONFLICT (program_id, category) DO UPDATE SET sub_limit_piasters = EXCLUDED.sub_limit_piasters, copay_bps = EXCLUDED.copay_bps, updated_at = now()::text`,
  [program.id, category, sub, bps]);
}
// المشتركين على الوثيقة ياخدوا البرنامج
const members = await db.query("UPDATE users SET program_id = $1 WHERE role = 'member' AND policy_id = $2 RETURNING full_name", [program.id, policy.id]);
await db.query('UPDATE policies SET pool_piasters = 5000000 WHERE id = $1 AND pool_piasters = 0', [policy.id]);

const rows = (await db.query('SELECT category, sub_limit_piasters, copay_bps FROM program_limits WHERE program_id = $1 ORDER BY id', [program.id])).rows;
console.log(`الوثيقة ${policy.policy_no} · البرنامج ${program.name_ar} · الحد الأقصى ${egp(program.annual_max_piasters)}`);
console.log(rows.map((r) => `${r.category}: ${r.sub_limit_piasters ? egp(r.sub_limit_piasters) : '—'} / ${(Number(r.copay_bps) / 100).toFixed(0)}%`).join(' · '));
console.log(`مشتركين اتربطوا بالبرنامج: ${members.rowCount} — ${members.rows.map((r) => r.full_name).join(' · ')}`);
const pool = (await db.query('SELECT pool_piasters FROM policies WHERE id = $1', [policy.id])).rows[0];
console.log(`وعاء الاستثناءات: ${egp(pool.pool_piasters)}`);
await db.end();
