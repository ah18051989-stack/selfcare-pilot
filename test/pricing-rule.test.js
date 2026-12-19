// قاعدة التسعير: السعر إجباري من التعاقد، التقديري بيتحجز على رصيد المشترك،
// والإغلاق بسعر أعلى محتاج موافقة إدارة الموافقات الطبية، وبسعر أقل بيرجع الفرق للرصيد.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { memberBalance } from '../src/lib/ledger.js';
import { effectivePrice } from '../src/lib/pricing.js';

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

async function openImagingRequest(app) {
  const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
  const doctor = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'Dr. Ahmed%'");
  const mri = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'");
  const scan = q.get(app.db, "SELECT * FROM providers WHERE type = 'scan' AND active = 1");
  const doc = new Client(app.base);
  await doc.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
  const made = await doc.post('/visits', {
    member_id: String(member.id), visit_date: dayIso(), complaint: 'ألم في الظهر',
    diagnosis_code: 'M54.5', diagnosis: 'ألم أسفل الظهر', plan: 'أشعة رنين',
    service_ids: [mri.id].map(String),
  });
  assert.ok([302, 303].includes(made.status), 'encounter created');
  const visitId = Number(String(made.location).split('/').pop());
  const request = q.get(app.db, `SELECT ar.* FROM approval_requests ar JOIN services s ON s.id = ar.service_id
                                 WHERE ar.visit_id = ? AND s.code = 'RAD-MRI'`, visitId);
  return { member, mri, scan, visitId, request };
}

test('pricing: a contract-priced service ignores a typed estimate and charges the member balance', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const mri = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'");
    const scan = q.get(app.db, "SELECT * FROM providers WHERE type = 'scan' AND active = 1");

    const client = new Client(app.base);
    await client.login('member@demo.local');
    const made = await client.post('/member/requests', {
      service_id: String(mri.id), provider_id: String(scan.id),
      medical_recommendation: 'أشعة رنين على الفقرات القطنية', estimated_amount: '1.00',
    });
    assert.equal(made.status, 303, 'the request is created');

    const request = q.get(app.db, 'SELECT * FROM approval_requests WHERE member_id = ? ORDER BY id DESC LIMIT 1', member.id);
    const contract = Number(effectivePrice(app.db, scan.id, mri.id, mri.contract_price_piasters).price);
    assert.equal(Number(request.estimated_amount_piasters), contract, 'the price comes from the contract, not the typed estimate');
    assert.notEqual(Number(request.estimated_amount_piasters), 100, 'the typed 1.00 EGP is ignored');

    const ledger = q.all(app.db, 'SELECT * FROM member_ledger WHERE approval_request_id = ?', request.id);
    assert.equal(ledger.length, 1, 'the estimate is posted to the member balance');
    assert.equal(ledger[0].kind, 'estimate');
    assert.equal(Number(ledger[0].amount_piasters), Number(request.patient_share_estimate_piasters), 'the member share is what is held');
    assert.equal(memberBalance(app.db, member.id), Number(request.patient_share_estimate_piasters), 'the balance equals the held share');
  } finally { await app.close(); }
});

test('pricing: closing below the estimate returns the difference to the member balance', async () => {
  const app = await boot();
  try {
    const { member, mri, scan, request } = await openImagingRequest(app);
    // نشيل سقف النصيب في الاختبار عشان الفرق بين التقديري والنهائي يبان
    q.run(app.db, 'UPDATE services SET patient_share_cap_piasters = NULL WHERE code = ?', 'RAD-MRI');
    const oldShare = Number(request.patient_share_estimate_piasters);
    assert.ok(oldShare > 0);

    const scanUser = new Client(app.base);
    await scanUser.login('admin@demo.local');
    scanUser.actAs(scan.id);
    await scanUser.post(`/perform/${request.id}/receive`);

    const lowerPrice = (Number(mri.contract_price_piasters) / 2) / 100;
    const delivered = await scanUser.post(`/perform/${request.id}/deliver`, { final_price: lowerPrice.toFixed(2) });
    assert.ok([302, 303].includes(delivered.status));

    const after = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', request.id);
    assert.ok(after.delivered_at, 'the service is closed');
    assert.ok(Number(after.patient_share_estimate_piasters) < oldShare, 'the share drops to the final price');

    const refunds = q.all(app.db, "SELECT * FROM member_ledger WHERE approval_request_id = ? AND kind = 'refund'", request.id);
    assert.equal(refunds.length, 1, 'a refund entry is written');
    assert.ok(Number(refunds[0].amount_piasters) < 0, 'the refund reduces the balance');
    assert.equal(Number(refunds[0].amount_piasters) + oldShare, Number(after.patient_share_estimate_piasters),
      'the refund is exactly the difference');
    assert.equal(memberBalance(app.db, member.id), Number(after.patient_share_estimate_piasters), 'the balance ends at the final share');
  } finally { await app.close(); }
});

test('pricing: closing above the estimate waits for the medical approvals department', async () => {
  const app = await boot();
  try {
    const { mri, scan, request } = await openImagingRequest(app);
    // من غير سقف نصيب، رفع السعر بيرفع نصيب المشترك فعلاً
    q.run(app.db, 'UPDATE services SET patient_share_cap_piasters = NULL WHERE code = ?', 'RAD-MRI');
    const oldShare = Number(request.patient_share_estimate_piasters);

    const scanUser = new Client(app.base);
    await scanUser.login('admin@demo.local');
    scanUser.actAs(scan.id);
    await scanUser.post(`/perform/${request.id}/receive`);

    const higher = (Number(mri.contract_price_piasters) * 2) / 100;
    assert.ok(oldShare > 0, 'the estimate holds a member share');
    const blocked = await scanUser.post(`/perform/${request.id}/deliver`, { final_price: higher.toFixed(2) });
    assert.ok([302, 303].includes(blocked.status));

    const stillOpen = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', request.id);
    assert.ok(!stillOpen.delivered_at, 'the service stays open until the price is approved');
    const pending = q.get(app.db, "SELECT * FROM price_adjustments WHERE approval_request_id = ? AND status = 'pending'", request.id);
    assert.ok(pending, 'a price change request is raised');
    assert.equal(Number(pending.new_piasters), Number(mri.contract_price_piasters) * 2);

    // إدارة الموافقات الطبية بتوافق
    const desk = new Client(app.base);
    await desk.login('approvals@demo.local');
    const list = await desk.get('/approvals/price-changes');
    assert.equal(list.status, 200, 'the approvals desk sees the price changes page');
    assert.ok(list.text.includes(request.request_no), 'the request is listed');
    const decided = await desk.post(`/approvals/price-changes/${pending.id}/decide`, { action: 'approve' });
    assert.equal(decided.status, 302);

    const approved = q.get(app.db, 'SELECT * FROM price_adjustments WHERE id = ?', pending.id);
    assert.equal(approved.status, 'approved');

    // دلوقتي الإغلاق بيمشي
    const delivered = await scanUser.post(`/perform/${request.id}/deliver`, { final_price: higher.toFixed(2) });
    assert.ok([302, 303].includes(delivered.status));
    const closed = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', request.id);
    assert.ok(closed.delivered_at, 'the service closes after the approval');
  } finally { await app.close(); }
});
