// فورم الكشف: بحث الخدمات بالمجموعات، الأسنان لتخصص الأسنان بس، والأدوية بمدة وجرعة
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: PROVIDER_PASSWORD });
  const app = createApp({ db, config: { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { db, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }
  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie?.() || [])) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  get(path) { return this.raw(path); }
  post(path, form = {}) { return this.raw(path, { method: 'POST', form: { _csrf: this.csrf, ...form } }); }
  async login(email, password = PASSWORD) {
    await this.get('/login');
    const res = await this.post('/login', { email, password });
    if (res.location) await this.get(res.location);
    return res;
  }
  json(path) { return this.raw(path).then((r) => JSON.parse(r.text)); }
}

test('the encounter form searches services by group, hides dental unless dentistry, and adds drugs with dose and duration', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const dentistry = q.get(app.db, "SELECT * FROM specialties WHERE name = 'Dentistry'");
    const ortho = q.get(app.db, "SELECT * FROM specialties WHERE name = 'Orthopedics'");
    assert.ok(dentistry, 'the dentistry specialty exists');

    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);

    // بحث التحاليل
    const labs = await doc.json('/visits/services?q=CBC');
    assert.equal(labs.groups.labs.length, 1);
    assert.equal(labs.groups.labs[0].code, 'LAB-CBC');
    assert.equal(labs.groups.dental.length, 0, 'dental is empty for an orthopaedic doctor');

    // خدمة أسنان مش بتظهر لتخصص غير الأسنان
    const dentalForOrtho = await doc.json('/visits/services?q=DENT&specialty=' + ortho.id);
    assert.equal(dentalForOrtho.groups.dental.length, 0);
    assert.equal(dentalForOrtho.groups.other.length, 0);

    // تخصص الأسنان بيشوف خدمات الأسنان
    const dentalForDentist = await doc.json('/visits/services?q=DENT&specialty=' + dentistry.id);
    assert.ok(dentalForDentist.groups.dental.length >= 3, 'a dentistry specialty sees the dental services');

    // الأدوية بالبحث
    const drugs = await doc.json('/visits/services?q=' + encodeURIComponent('para'));
    assert.ok(Array.isArray(drugs.groups.drugs), 'the drugs group is always present');

    // إضافة دواء بمدة وجرعة على الكشف
    const drugService = q.get(app.db, "SELECT * FROM services WHERE category = 'Drugs' AND active = 1 LIMIT 1");
    const made = await doc.post('/visits', {
      member_id: String(member.id), visit_date: new Date().toISOString().slice(0, 10),
      complaint: 'صداع', diagnosis_code: 'M54.5', diagnosis: 'ألم', plan: 'دواء',
      service_ids: String(drugService.id),
      drug_lines: 'Panadol (Paracetamol) — 500mg twice daily — 5 day(s)',
    });
    assert.ok([302, 303].includes(made.status), `encounter created (${made.status})`);
    const visitId = Number(String(made.location).split('/').pop());
    const rows = q.all(app.db, 'SELECT * FROM approval_requests WHERE visit_id = ?', visitId);
    assert.equal(rows.length, 2, 'the chosen service plus the drug line');
    const drugRow = rows.find((r) => String(r.medical_recommendation).includes('Panadol'));
    assert.ok(drugRow, 'the drug line is stored with its name, dose and duration');
    assert.ok(drugRow.medical_recommendation.includes('5 day(s)'));
  } finally {
    await app.close();
  }
});
