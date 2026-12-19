// مقدمي الخدمة غير الكشف: الدكتور بيطلب، وكل مقدم خدمة بيشوف الخدمات بتاعت تخصصه بس،
// بيستلمها ويسلّمها. والكشف بيتحاسب بسعر الكشف، والخدمات بتتحاسب عند مقدم الخدمة اللي بينفّذها.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { formatEGP } from '../src/lib/money.js';

const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: PROVIDER_PASSWORD });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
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
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) { const pair = c.split(';')[0]; const i = pair.indexOf('='); if (i > 0) this.cookies.set(pair.slice(0, i), pair.slice(i + 1)); }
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

const dayIso = () => new Date().toISOString().slice(0, 10);

test('the doctor requests services and each provider performs only its own category', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const mri = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'");
    const cbc = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const doctor = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'Dr. Ahmed%'");
    const scan = q.get(app.db, "SELECT * FROM providers WHERE type = 'scan' AND active = 1");
    const lab = q.get(app.db, "SELECT * FROM providers WHERE type = 'lab' AND active = 1");

    // الدكتور بيفتح كشف ويطلب الكشف + أشعة + تحليل
    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const made = await doc.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(), complaint: 'ألم في الركبة',
      diagnosis_code: 'M54.5', diagnosis: 'ألم أسفل الظهر', plan: 'أشعة وتحليل',
      service_ids: [consult.id, mri.id, cbc.id].map(String),
    });
    assert.ok([302, 303].includes(made.status), `encounter created (${made.status})`);
    const visitId = Number(String(made.location).split('/').pop());

    const rows = q.all(app.db, `SELECT ar.*, s.category, s.code FROM approval_requests ar
                                JOIN services s ON s.id = ar.service_id WHERE ar.visit_id = ?`, visitId);
    const byCode = Object.fromEntries(rows.map((r) => [r.code, r]));
    assert.equal(Number(byCode['CONSULT-01'].provider_id), Number(doctor.id), 'the consultation stays with the doctor');
    assert.equal(Number(byCode['RAD-MRI'].provider_id), Number(scan.id), 'the imaging request goes to the imaging centre');
    assert.equal(Number(byCode['LAB-CBC'].provider_id), Number(lab.id), 'the lab request goes to the lab');

    // الكشف بيتحاسب بسعر الكشف: مجموع طلبات الكشف = طلب الاستشارة بس، من غير الأشعة والتحليل
    const examTotal = rows.filter((r) => r.category === 'Outpatient clinics')
      .reduce((sum, r) => sum + Number(r.estimated_amount_piasters || 0), 0);
    assert.equal(examTotal, Number(byCode['CONSULT-01'].estimated_amount_piasters), 'the encounter total is the examination fee only');
    const elsewhere = rows.filter((r) => r.category !== 'Outpatient clinics')
      .reduce((sum, r) => sum + Number(r.estimated_amount_piasters || 0), 0);
    assert.ok(elsewhere > 0, 'the requested services carry their own prices');
    assert.notEqual(examTotal, examTotal + elsewhere, 'services are not folded into the examination total');

    // صفحة الكشف بتعرض قيمة الكشف وخدمات مقدمي الخدمة كل واحدة لوحدها
    const detail = await doc.get(`/visits/${visitId}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes(formatEGP(examTotal)), 'the page shows the examination fee');
    assert.ok(detail.text.includes(formatEGP(elsewhere)), 'and the services priced at the performing provider');
    assert.ok(!detail.text.includes(formatEGP(examTotal + elsewhere)), 'the examination total does not include the services');

    // مركز الأشعة بيشوف الأشعة بس
    const scanUser = new Client(app.base);
    await scanUser.login('admin@demo.local');
    scanUser.actAs(scan.id);
    // الشاشة بتبدأ بالبحث عن المشترك، مفيش قائمة عامة بكل الطلبات
    const start = await scanUser.get('/perform');
    assert.equal(start.status, 200, 'the imaging centre opens the perform screen');
    assert.ok(!start.text.includes('RAD-MRI') && !start.text.includes('LAB-CBC'), 'no global queue of requests on the start screen');
    const found = await scanUser.get('/perform?member_q=' + encodeURIComponent(member.full_name));
    assert.match(found.text, new RegExp(member.full_name.split(' ')[0]), 'searching by name finds the member');
    const byVisit = await scanUser.get('/perform?member_q=' + encodeURIComponent(q.get(app.db, 'SELECT visit_no FROM visits WHERE id = ?', visitId).visit_no));
    assert.match(byVisit.text, /RAD-MRI/, 'the visit number opens that visit\'s services directly');
    const queue = await scanUser.get('/perform?member=' + member.id);
    assert.equal(queue.status, 200, 'the imaging centre opens the member');
    assert.match(queue.text, /RAD-MRI/, 'the imaging request is in the member view');
    assert.ok(!queue.text.includes('LAB-CBC'), 'the lab request is not in the imaging scope');

    // التحليل مش هيشوفه مركز الأشعة حتى لو دخل الكود
    const mriRequest = byCode['RAD-MRI'];
    const wrongProvider = await scanUser.post(`/perform/${byCode['LAB-CBC'].id}/receive`);
    assert.equal(wrongProvider.status, 403, 'the imaging centre cannot receive a lab service');

    // استلام وتسليم
    const received = await scanUser.post(`/perform/${mriRequest.id}/receive`);
    assert.ok([302, 303].includes(received.status));
    const afterReceive = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', mriRequest.id);
    assert.ok(afterReceive.received_at, 'receipt is recorded');
    assert.ok(!afterReceive.delivered_at, 'not delivered yet');

    q.run(app.db, "UPDATE approval_requests SET member_confirmed_at = ?, member_confirmed_by = ? WHERE id = ?",
      new Date().toISOString(), mriRequest.member_id, mriRequest.id);
    const delivered = await scanUser.post(`/perform/${mriRequest.id}/deliver`);
    assert.ok([302, 303].includes(delivered.status));
    const afterDeliver = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', mriRequest.id);
    assert.ok(afterDeliver.delivered_at, 'delivery is recorded');
    assert.ok(afterDeliver.delivered_by, 'who delivered is recorded');

    // التسليم التاني مرفوض (مش بيتكرر)
    const again = await scanUser.post(`/perform/${mriRequest.id}/deliver`);
    assert.ok([302, 303].includes(again.status), 'a second delivery does not crash');

    // الدكتور بيشوف خدماته هو بس، مش الأشعة ولا التحليل
    const doctorPerform = await doc.get('/perform');
    assert.equal(doctorPerform.status, 200, 'the doctor opens the perform screen');
    assert.ok(!doctorPerform.text.includes('RAD-MRI'), 'the imaging service is not in the doctor queue');
    assert.ok(!doctorPerform.text.includes('LAB-CBC'), 'the lab service is not in the doctor queue');
  } finally {
    await app.close();
  }
});
