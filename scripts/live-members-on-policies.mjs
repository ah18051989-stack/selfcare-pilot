// ربط كل المشتركين الموجودين بوثيقة وبرنامج، وتفعيل شاشة حدود التغطية لهم
import pg from 'pg';
import fs from 'fs';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
const egp = (p) => (Number(p || 0) / 100).toFixed(2);

// الوثيقة اللي عليها برامج فعلاً (وثيقة الديمو)
const target = (await db.query(`SELECT pp.id AS program_id, pp.name_ar, pp.annual_max_piasters, p.id AS policy_id, p.policy_no
  FROM policy_programs pp JOIN policies p ON p.id = pp.policy_id WHERE pp.active = 1 ORDER BY pp.id LIMIT 1`)).rows[0];
if (!target) { console.log('مفيش برنامج على أي وثيقة'); process.exit(0); }
console.log(`البرنامج المستهدف: ${target.name_ar} على ${target.policy_no} — حد ${egp(target.annual_max_piasters)}`);

const before = (await db.query(`SELECT
    COUNT(*)::int AS members,
    COUNT(policy_id)::int AS with_policy,
    COUNT(program_id)::int AS with_program,
    COUNT(*) FILTER (WHERE show_coverage_limits = 1)::int AS limits_on
  FROM users WHERE role = 'member'`)).rows[0];
console.log('قبل:', JSON.stringify(before));

const moved = await db.query(`UPDATE users SET policy_id = $1, program_id = $2, show_coverage_limits = 1
  WHERE role = 'member' AND (policy_id IS DISTINCT FROM $1 OR program_id IS DISTINCT FROM $2 OR show_coverage_limits <> 1)
  RETURNING full_name`, [target.policy_id, target.program_id]);
console.log(`اتظبطوا: ${moved.rowCount} — ${moved.rows.map((r) => r.full_name).join(' · ')}`);

const after = (await db.query(`SELECT
    COUNT(*)::int AS members,
    COUNT(policy_id)::int AS with_policy,
    COUNT(program_id)::int AS with_program,
    COUNT(*) FILTER (WHERE show_coverage_limits = 1)::int AS limits_on
  FROM users WHERE role = 'member'`)).rows[0];
console.log('بعد:', JSON.stringify(after));

// كل مشترك عنده حدود فعلية؟
const limits = (await db.query('SELECT category, sub_limit_piasters, copay_bps FROM program_limits WHERE program_id = $1 ORDER BY id', [target.program_id])).rows;
console.log('حدود البرنامج: ' + limits.map((r) => `${r.category} ${r.sub_limit_piasters ? egp(r.sub_limit_piasters) : '—'}/${(Number(r.copay_bps) / 100).toFixed(0)}%`).join(' · '));
await db.end();
