// تأكيد الخدمة من ناحية المشترك:
// الكشف بيتوافق عليه تلقائيًا وبيقف على تأكيد المشترك، وباقي الخدمات مقدم الخدمة بيستلمها ويسلّمها
// وبعدها المشترك بيأكد. الخدمة مش مكتملة قبل تأكيد المشترك.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { fulfilmentState, isComplete } from '../src/lib/perform.js';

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
  actAs(id) { this.cookies.set('sc_act_as', String(id)); }
}

test('the examination waits on the member, other services wait on the provider then the member', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const mri = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'");
    const scan = q.get(app.db, "SELECT * FROM providers WHERE type = 'scan' AND active = 1");

    // الطبيب بيفتح كشف بالكشف + أشعة
    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', 'Provider@2026');
    const made = await doc.post('/visits', {
      member_id: String(member.id), visit_date: new Date().toISOString().slice(0, 10),
      complaint: 'ألم', diagnosis_code: 'M54.5', diagnosis: 'ألم', plan: 'أشعة',
      service_ids: [String(consult.id), String(mri.id)],
    });
    assert.ok([302, 303].includes(made.status));
    const visitId = Number(String(made.location).split('/').pop());

    const rows = q.all(app.db, `SELECT ar.*, s.code, s.category FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id WHERE ar.visit_id = ?`, visitId);
    const exam = rows.find((r) => r.code === 'CONSULT-01');
    const imaging = rows.find((r) => r.code === 'RAD-MRI');

    // الكشف: متوافق تلقائيًا وبيقف على تأكيد المشترك مباشرة
    assert.equal(exam.status, 'approved', 'the examination is approved automatically');
    assert.equal(fulfilmentState(exam, exam.category), 'awaiting_member_confirmation');
    assert.equal(isComplete(fulfilmentState(exam, exam.category)), false);

    // الأشعة: لازم مقدم الخدمة يستلم ويسلّم الأول
    assert.equal(fulfilmentState(imaging, imaging.category), 'ready');
    assert.equal(isComplete(fulfilmentState(imaging, imaging.category)), false);

    // المشترك بيشوف الكشف مستني تأكيده
    const mem = new Client(app.base);
    await mem.login('member@demo.local');
    const page = await mem.get('/member/services');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes(exam.code), 'the examination shows on the member confirmation page');
    assert.ok(!page.text.includes(imaging.code), 'an undelivered imaging service does not');

    // المشترك بيأكد الكشف
    const confirmed = await mem.post(`/member/services/${exam.id}/confirm`, {});
    assert.ok([302, 303].includes(confirmed.status));
    const examAfter = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', exam.id);
    assert.ok(examAfter.member_confirmed_at, 'the confirmation is recorded');
    assert.equal(isComplete(fulfilmentState(examAfter, exam.category)), true);

    // مقدم الخدمة بيستلم الأشعة ويسلّمها
    const scanUser = new Client(app.base);
    await scanUser.login('admin@demo.local');
    scanUser.actAs(scan.id);
    assert.ok([302, 303].includes((await scanUser.post(`/perform/${imaging.id}/receive`, {})).status));
    assert.ok([302, 303].includes((await scanUser.post(`/perform/${imaging.id}/deliver`, {})).status));

    const delivered = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', imaging.id);
    assert.equal(fulfilmentState(delivered, delivered.category), 'awaiting_member_confirmation');
    assert.equal(isComplete(fulfilmentState(delivered, delivered.category)), false, 'delivered is not complete before the member confirms');

    // المشترك بيشوفها وبقى يقدر يأكدها
    const page2 = await mem.get('/member/services');
    assert.ok(page2.text.includes(imaging.code), 'the delivered service waits on the member');
    assert.ok([302, 303].includes((await mem.post(`/member/services/${imaging.id}/confirm`, {})).status));
    const finalRow = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', imaging.id);
    assert.equal(isComplete(fulfilmentState(finalRow, finalRow.category)), true);

    // مقدم الخدمة بيشوف تأكيد المشترك
    const queue = await scanUser.get('/perform');
    assert.equal(queue.status, 200);
  } finally {
    await app.close();
  }
});
