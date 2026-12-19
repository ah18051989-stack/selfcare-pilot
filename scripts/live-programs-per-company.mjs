// تصحيح: كل وثيقة يبقى لها برنامجها، والمشترك يفضل على وثيقة شركته
import pg from 'pg';
import fs from 'fs';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
const egp = (p) => (Number(p || 0) / 100).toFixed(2);

const template = (await db.query('SELECT * FROM policy_programs ORDER BY id LIMIT 1')).rows[0];
const templateLimits = (await db.query('SELECT * FROM program_limits WHERE program_id = $1', [template.id])).rows;
const policies = (await db.query(`SELECT p.*, c.name AS company_name FROM policies p JOIN companies c ON c.id = p.company_id ORDER BY p.id`)).rows;

for (const policy of policies) {
  let program = (await db.query('SELECT * FROM policy_programs WHERE policy_id = $1 ORDER BY id LIMIT 1', [policy.id])).rows[0];
  if (!program) {
    program = (await db.query(`INSERT INTO policy_programs (policy_id, name, name_ar, annual_max_piasters, note, active, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,1,now()::text,now()::text) RETURNING *`,
    [policy.id, template.name, template.name_ar, template.annual_max_piasters, template.note])).rows[0];
    for (const row of templateLimits) {
      await db.query(`INSERT INTO program_limits (program_id, category, sub_limit_piasters, copay_bps, created_at, updated_at)
        VALUES ($1,$2,$3,$4,now()::text,now()::text) ON CONFLICT (program_id, category) DO NOTHING`,
      [program.id, row.category, row.sub_limit_piasters, row.copay_bps]);
    }
  }
  // مشتركي الشركة على برنامج وثيقتهم
  const moved = await db.query(`UPDATE users u SET program_id = $2, show_coverage_limits = 1
    FROM companies c WHERE c.id = $3 AND u.role = 'member' AND u.policy_id = $1
      AND (u.program_id IS DISTINCT FROM $2 OR u.show_coverage_limits <> 1)
    RETURNING u.full_name`, [policy.id, program.id, policy.company_id]);
  console.log(`${policy.policy_no} (${policy.company_name}) → برنامج ${program.name_ar} — اتظبط ${moved.rowCount}: ${moved.rows.map((r) => r.full_name).join(' · ')}`);
}

// اللي لسه من غير وثيقة: على وثيقة أول شركة
const orphan = (await db.query("SELECT COUNT(*)::int AS n FROM users WHERE role = 'member' AND (policy_id IS NULL OR program_id IS NULL)")).rows[0];
console.log('مشتركين لسه من غير وثيقة/برنامج:', orphan.n);

const summary = (await db.query(`SELECT p.policy_no, c.name AS company, pp.name_ar AS program, COUNT(u.id)::int AS members
  FROM policies p JOIN companies c ON c.id = p.company_id
  LEFT JOIN policy_programs pp ON pp.id = (SELECT id FROM policy_programs x WHERE x.policy_id = p.id ORDER BY x.id LIMIT 1)
  LEFT JOIN users u ON u.policy_id = p.id AND u.role = 'member'
  GROUP BY p.policy_no, c.name, pp.name_ar ORDER BY p.policy_no`)).rows;
console.log(JSON.stringify(summary));
await db.end();
