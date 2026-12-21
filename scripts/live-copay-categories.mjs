// إضافة فئتي العيادات الخارجية والعلاج الطبيعي لكل برنامج، وتحويل التحمّل لمصدر البرنامج
import pg from 'pg';
import fs from 'fs';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
const programs = (await db.query('SELECT id, name_ar FROM policy_programs')).rows;
const rows = [['consultation', 0, 2000], ['physiotherapy', 0, 2500]];
for (const program of programs) {
  for (const [category, sub, bps] of rows) {
    await db.query(`INSERT INTO program_limits (program_id, category, sub_limit_piasters, copay_bps, created_at, updated_at)
      VALUES ($1,$2,$3,$4,now()::text,now()::text)
      ON CONFLICT (program_id, category) DO UPDATE SET copay_bps = EXCLUDED.copay_bps, updated_at = now()::text`,
    [program.id, category, sub, bps]);
  }
}
const all = (await db.query('SELECT pp.name_ar, p.policy_no, pl.category, pl.sub_limit_piasters, pl.copay_bps FROM program_limits pl JOIN policy_programs pp ON pp.id = pl.program_id JOIN policies p ON p.id = pp.policy_id ORDER BY p.policy_no, pl.id')).rows;
for (const program of programs) {
  const mine = all.filter((r) => r.name_ar === program.name_ar);
  console.log(`${mine[0].policy_no}: ` + mine.map((r) => `${r.category} ${(Number(r.copay_bps) / 100).toFixed(0)}%${r.sub_limit_piasters ? ' / حد ' + (Number(r.sub_limit_piasters) / 100).toFixed(0) : ''}`).join(' · '));
}
await db.end();
