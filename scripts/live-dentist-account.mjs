// حساب طبيب أسنان تجريبي + تفعيل قاعدة موافقة على خدمة عشان الديمو
import { Client } from 'pg';
import bcrypt from 'bcryptjs';
import fs from 'fs';

const url = fs.readFileSync('/tmp/dburl.txt', 'utf8').trim();
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();

const spec = await c.query("SELECT id FROM specialties WHERE name ILIKE 'Dentistry' LIMIT 1");
const specId = spec.rows[0]?.id || null;
const hash = await bcrypt.hash('Provider@2026', 10);

let prov = await c.query("SELECT id FROM providers WHERE name = 'Dr. Yasmine Adel'");
let pid;
if (!prov.rows.length) {
  const r = await c.query(
    `INSERT INTO providers (name, type, city, specialty, specialty_id, created_at)
     VALUES ('Dr. Yasmine Adel','doctor','Cairo','Dentistry',$1, now()) RETURNING id`, [specId]);
  pid = r.rows[0].id;
} else pid = prov.rows[0].id;

const u = await c.query("SELECT id FROM users WHERE email = 'dentist@demo.local'");
if (!u.rows.length) {
  await c.query(`INSERT INTO users (email, password_hash, full_name, role, provider_id, created_at)
                 VALUES ('dentist@demo.local',$1,'Dr. Yasmine Adel','provider',$2, now())`, [hash, pid]);
}

// خدمة واحدة تحتاج مراجعة + ربط تشخيص + تفعيل قاعدة التكرار
await c.query("UPDATE services SET approval_mode='review' WHERE code='DENT-RCT'");
await c.query("UPDATE services SET repeat_rule='escalate' WHERE code='DENT-CROWN'");
const fill = await c.query("SELECT id FROM services WHERE code='DENT-FILL'");
if (fill.rows.length) {
  await c.query(`INSERT INTO service_diagnoses (service_id, code, mode, note)
                 VALUES ($1,'K02.1','allow','تسوس العاج')
                 ON CONFLICT (service_id, code) DO NOTHING`, [fill.rows[0].id]);
}
const rows = await c.query(`SELECT s.code, s.approval_mode, s.repeat_rule,
  (SELECT count(*) FROM service_diagnoses d WHERE d.service_id=s.id) AS dx
  FROM services s ORDER BY s.code`);
console.log(rows.rows.filter(r => r.approval_mode !== 'auto_approve' || r.repeat_rule !== 'off' || Number(r.dx) > 0));
console.log('provider', pid, 'specialty', specId);
await c.end();
