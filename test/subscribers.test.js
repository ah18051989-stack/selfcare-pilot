// نوع المشترك: الموظف الأساسي والتابعين والمتقاعد — على الوثيقة وفي بحث الكشف.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { SUBSCRIBER_TYPES, countByType } from '../src/lib/subscribers.js';

const PASSWORD = 'Pilot@12345';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: 'Provider@2026' });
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

test('a dependent carries a principal employee number and shows its subscriber type', async () => {
  const app = await boot();
  try {
    const policy = q.get(app.db, 'SELECT * FROM policies ORDER BY id LIMIT 1');
    const admin = new Client(app.base);
    await admin.login('ahmed@demo.local');
    await admin.get(`/admin/policies/${policy.id}`);

    // تابع من غير رقم الموظف الأساسي → مرفوض
    const missing = await admin.post(`/admin/policies/${policy.id}/members/new`, {
      full_name: 'Sara Ibrahim', email: 'sara.ibrahim@demo.local', employee_no: 'NILE-9001',
      gender: 'female', subscriber_type: 'child',
    });
    assert.equal(missing.status, 400, 'a dependent without the principal employee number is refused');

    // تابع برقم الموظف الأساسي → مقبول
    const made = await admin.post(`/admin/policies/${policy.id}/members/new`, {
      full_name: 'Sara Ibrahim', email: 'sara.ibrahim@demo.local', employee_no: 'NILE-9001',
      gender: 'female', subscriber_type: 'child', principal_employee_no: 'NILE-2011',
    });
    assert.ok([302, 303].includes(made.status), `dependent created (${made.status})`);
    const child = q.get(app.db, "SELECT * FROM users WHERE email = 'sara.ibrahim@demo.local'");
    assert.equal(child.subscriber_type, 'child');
    assert.equal(child.principal_employee_no, 'NILE-2011');

    // موظف أساسي برقم أساسي → مرفوض (الرقم للتابعين بس)
    const wrong = await admin.post(`/admin/policies/${policy.id}/members/new`, {
      full_name: 'Hany Adel', email: 'hany.adel@demo.local', employee_no: 'NILE-9002',
      subscriber_type: 'employee', principal_employee_no: 'NILE-2011',
    });
    assert.equal(wrong.status, 400, 'an employee does not carry a principal employee number');

    // منصة صاحب الوثيقة بتعرض النوع والأعداد
    const owner = new Client(app.base);
    await owner.login('policy@demo.local');
    const dash = await owner.get('/policy');
    assert.equal(dash.status, 200);
    const counts = countByType(q.all(app.db, "SELECT subscriber_type FROM users WHERE policy_id = ? AND role = 'member'", policy.id));
    assert.equal(counts.child, 1, 'the dependent is counted under children');
    assert.ok(counts.employee >= 1);
    assert.ok(dash.text.includes('subscriber.child') === false, 'the label is translated, not a raw key');

    // بحث الكشف بيرجّع نوع المشترك
    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', 'Provider@2026');
    const found = await doc.json('/visits/members?q=NILE-9001');
    assert.equal(found.members.length, 1);
    assert.equal(found.members[0].subscriber_type, 'child');
    assert.equal(found.members[0].principal_employee_no, 'NILE-2011');
  } finally {
    await app.close();
  }
});

test('subscriber types are the five agreed ones', () => {
  assert.deepEqual(SUBSCRIBER_TYPES, ['employee', 'spouse', 'child', 'parent', 'retiree']);
});
