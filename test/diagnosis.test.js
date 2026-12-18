// التشخيص في الكشف: أكتر من كود ICD-10 (بحد أدنى واحد)، ومنع التعارض بين الأكواد، والأشعة بتاخد تشخيص الكشف
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { getIcd10, loadIcd10 } from '../src/db/icd10.js';

const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: PROVIDER_PASSWORD });
  if (!getIcd10(db, 'I10')) loadIcd10(db);
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }

  cookieHeader() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }

  absorb(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
      const k = pair.slice(0, i);
      const v = pair.slice(i + 1);
      if (!v) this.cookies.delete(k); else this.cookies.set(k, v);
    }
  }

  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = this.cookieHeader();
    let body;
    if (form) {
      // repeated fields (a second diagnosis) must arrive as repeated keys, not one comma-joined value
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) {
        if (Array.isArray(v)) v.forEach((item) => params.append(k, String(item)));
        else params.append(k, String(v));
      }
      body = params.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    this.absorb(res);
    const text = await res.text();
    return { status: res.status, location: res.headers.get('location'), text };
  }

  async get(path) {
    const res = await this.raw(path);
    const m = res.text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return res;
  }

  async post(path, form = {}) {
    if (!this.csrf) await this.get('/');
    const payload = { _csrf: this.csrf, ...form };
    const res = await this.raw(path, { method: 'POST', form: payload });
    const m = res.text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return res;
  }

  async login(email, password = PASSWORD) {
    await this.get('/login');
    return this.post('/login', { email, password });
  }
}

const dayIso = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

test('an encounter keeps every diagnosis code, the first one is primary', async () => {
  const { db, base, close } = await boot();
  try {
    const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const ortho = new Client(base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    await ortho.get('/visits/new');

    const made = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(0),
      complaint: 'ألم أسفل الظهر مع دوخة', diagnosis: 'التهاب فقرات قطني',
      diagnosis_code: ['M54.5', 'I10'], plan: 'علاج طبيعي ومتابعة',
    });
    assert.equal(made.status, 303, made.text.slice(0, 300));

    const visit = q.get(db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(visit.diagnosis_code, 'M54.5', 'the first code is stored on the encounter');
    const rows = q.all(db, 'SELECT * FROM visit_diagnoses WHERE visit_id = ? ORDER BY position', visit.id);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.code), ['M54.5', 'I10']);
    assert.equal(Number(rows[0].is_primary), 1);
    assert.equal(Number(rows[1].is_primary), 0);

    const page = await ortho.get(`/visits/${visit.id}`);
    assert.ok(page.text.includes('M54.5'));
    assert.ok(page.text.includes('I10'));
  } finally { await close(); }
});

test('an encounter cannot be saved without a single ICD-10 code', async () => {
  const { db, base, close } = await boot();
  try {
    const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const ortho = new Client(base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    await ortho.get('/visits/new');
    const before = Number(q.get(db, 'SELECT COUNT(*) AS n FROM visits').n);

    const made = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(0),
      complaint: 'صداع', diagnosis: 'صداع توتري', plan: 'مسكن',
    });
    assert.equal(made.status, 400);
    assert.ok(made.text.includes('Choose an ICD-10 diagnosis'), made.text.replace(/<[^>]+>/g, ' ').slice(0, 300));
    assert.equal(Number(q.get(db, 'SELECT COUNT(*) AS n FROM visits').n), before, 'nothing was created');
  } finally { await close(); }
});

test('conflicting codes are refused with the reason kept in the rules table', async () => {
  const { db, base, close } = await boot();
  try {
    const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const ortho = new Client(base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    // the Arabic interface gets the Arabic reason
    q.run(db, "UPDATE users SET locale = 'ar' WHERE email = 'doctor.ortho@demo.local'");
    await ortho.get('/visits/new');
    const before = Number(q.get(db, 'SELECT COUNT(*) AS n FROM visits').n);

    const made = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(0),
      complaint: 'متابعة ضغط', diagnosis: 'متابعة', diagnosis_code: ['I10', 'I95.9'], plan: 'قياس الضغط',
    });
    assert.equal(made.status, 400);
    assert.ok(made.text.includes('ضغط عالي') && made.text.includes('ضغط واطي'), made.text.slice(0, 300));
    assert.equal(Number(q.get(db, 'SELECT COUNT(*) AS n FROM visits').n), before, 'nothing was created');

    // the rule is data, not code: switching it off in the table lets the same pair through
    q.run(db, 'UPDATE diagnosis_conflicts SET active = 0');
    const allowed = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(0),
      complaint: 'متابعة ضغط', diagnosis: 'متابعة', diagnosis_code: ['I10', 'I95.9'], plan: 'قياس الضغط',
    });
    assert.equal(allowed.status, 303, allowed.text.slice(0, 300));
  } finally { await close(); }
});

test('an imaging order on an encounter inherits the encounter diagnosis and cannot change it', async () => {
  const { db, base, close } = await boot();
  try {
    const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const ortho = new Client(base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const imaging = q.get(db, "SELECT * FROM services WHERE category = 'Imaging' AND active = 1 LIMIT 1");
    await ortho.get('/visits/new');

    const made = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(0),
      complaint: 'ألم ركبة', diagnosis: 'خشونة ركبة', diagnosis_code: 'M17.9', plan: 'أشعة',
      service_ids: [String(imaging.id)],
    });
    assert.equal(made.status, 303, made.text.slice(0, 300));
    const visit = q.get(db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    const order = q.get(db, 'SELECT * FROM approval_requests WHERE visit_id = ? ORDER BY id DESC LIMIT 1', visit.id);
    assert.ok(order, 'the imaging order exists');
    assert.equal(order.diagnosis_code, 'M17.9', 'the order carries the encounter diagnosis');
    assert.ok(order.medical_recommendation.includes('خشونة ركبة'), 'and the written diagnosis too');

    const page = await ortho.get(`/visits/${visit.id}`);
    assert.ok(page.text.includes('M17.9'), 'the encounter page shows the diagnosis the orders inherit');
    assert.ok(page.text.includes('مينفعش يتغيّر') || page.text.includes('cannot be changed'), 'and says it cannot be changed');
  } finally { await close(); }
});
