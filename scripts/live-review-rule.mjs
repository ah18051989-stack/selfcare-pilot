// إثبات على السيرفر الحي: خدمة مربوطة بتشخيص والزيارة بتشخيص تاني → مراجعة (مش رفض)
import { Client } from 'pg';
import fs from 'fs';

const BASE = 'https://selfcare-pilot.onrender.com';
const db = new Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

const member = (await db.query("SELECT id FROM users WHERE employee_no = 'EMP-1001'")).rows[0];
const service = (await db.query("SELECT id, code FROM services WHERE code = 'DENT-FILL'")).rows[0];
const bindings = (await db.query('SELECT code, mode FROM service_diagnoses WHERE service_id = $1', [service.id])).rows;

function client() {
  const jar = new Map(); let csrf = '';
  return {
    async raw(path, { method = 'GET', form } = {}) {
      const h = {}; if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      let body; if (form) { body = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
      const res = await fetch(BASE + path, { method, headers: h, body, redirect: 'manual' });
      for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); if (i > 0) jar.set(p.slice(0, i), p.slice(i + 1)); }
      const t = await res.text(); const m = t.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
      return { status: res.status, location: res.headers.get('location'), text: t };
    },
    get(p) { return this.raw(p); },
    post(p, f = {}) { return this.raw(p, { method: 'POST', form: { _csrf: csrf, ...f } }); },
    async login(e, pw) { await this.get('/login'); const r = await this.post('/login', { email: e, password: pw }); if (r.location) await this.get(r.location); return r; },
  };
}

const c = client();
await c.login('dentist@demo.local', 'Provider@2026');
const today = new Date().toISOString().slice(0, 10);
const made = await c.post('/visits', {
  member_id: String(member.id), visit_date: today,
  complaint: 'ألم في الضرس', diagnosis_code: 'K02.9', diagnosis: 'تسوس',
  plan: 'حشو', service_ids: String(service.id), tooth_fdi: process.argv[2] || '46',
});
console.log('POST', made.status, made.location);

const row = (await db.query(`SELECT ar.status, ar.decision_reason, v.visit_no, v.id
  FROM approval_requests ar JOIN visits v ON v.id = ar.visit_id
  WHERE ar.service_id = $1 ORDER BY ar.id DESC LIMIT 1`, [service.id])).rows[0];
console.log(JSON.stringify({ bindings, ...row }, null, 1));

if (row) {
  const page = await c.get('/visits/' + row.id);
  console.log('detail', page.status, page.text.includes('needs a review') ? 'reason-on-page' : 'reason-MISSING');
}
await db.end();
