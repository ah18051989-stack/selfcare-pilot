// تحميل الفئات: بريميوم > جولد > سيلفر، وتوزيعها على المقدمين الحاليين، وسقف فئة لكل برنامج
import pg from 'pg';
import fs from 'fs';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

const tiers = [
  { code: 'premium', name: 'Premium', name_ar: 'بريميوم', level: 3 },
  { code: 'gold', name: 'Gold', name_ar: 'جولد', level: 2 },
  { code: 'silver', name: 'Silver', name_ar: 'سيلفر', level: 1 },
];
for (const t of tiers) {
  await db.query(`INSERT INTO provider_tiers (code, name, name_ar, level, active, created_at) VALUES ($1,$2,$3,$4,1,now()::text)
    ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, name_ar = EXCLUDED.name_ar, level = EXCLUDED.level`, [t.code, t.name, t.name_ar, t.level]);
}
console.log('الفئات: ' + tiers.map((t) => `${t.name_ar}(${t.level})`).join(' · '));

// توزيع المقدمين حسب نوعهم ومستواهم
const byType = { hospital: 'premium', clinic: 'gold', doctor: 'gold', lab: 'silver', scan: 'silver', pharmacy: 'silver' };
const providers = (await db.query('SELECT id, name, type, tier FROM providers ORDER BY id')).rows;
for (const p of providers) {
  const tier = byType[p.type] || 'silver';
  await db.query('UPDATE providers SET tier = $1 WHERE id = $2', [tier, p.id]);
}
const dist = (await db.query('SELECT tier, COUNT(*)::int AS n FROM providers GROUP BY tier ORDER BY tier')).rows;
console.log('توزيع المقدمين: ' + JSON.stringify(dist));
console.log(providers.map((p) => `${p.name} (${p.type}) → ${byType[p.type] || 'silver'}`).join(' · '));

// سقف الفئة على كل برنامج: بريميوم = بيغطي كل المقدمين
const programs = (await db.query('SELECT pp.id, pp.name_ar, p.policy_no FROM policy_programs pp JOIN policies p ON p.id = pp.policy_id')).rows;
for (const program of programs) {
  await db.query("UPDATE policy_programs SET tier_ceiling = COALESCE(tier_ceiling, 'premium') WHERE id = $1", [program.id]);
}
const progs = (await db.query('SELECT pp.name_ar, pp.tier_ceiling, p.policy_no FROM policy_programs pp JOIN policies p ON p.id = pp.policy_id ORDER BY pp.id')).rows;
console.log('البرامج: ' + progs.map((r) => `${r.policy_no}/${r.name_ar} → ${r.tier_ceiling}`).join(' · '));
await db.end();
