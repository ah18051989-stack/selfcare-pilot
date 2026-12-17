// اختبارات مساعد الكليمز: اقتراح التسعير، أسباب الرفض، وتجهيز الدفعة المجمعة.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { claimPricingBrief, pricingAdviceText, providerBatchBrief, batchAdviceText } from '../src/lib/claims-advice.js';
import { computeClaim } from '../src/lib/money.js';

const PASSWORD = 'Pilot@12345';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }

  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) {
      body = new URLSearchParams(form).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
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
}

const svc = (db, code) => q.get(db, 'SELECT * FROM services WHERE code = ?', code);
const prov = (db, type) => q.get(db, 'SELECT * FROM providers WHERE type = ? ORDER BY id LIMIT 1', type);

test('مساعد الكليمز: مطالبة بدون فاتورة → «محتاج بيانات الفاتورة»، وبعد إدخال مبلغ أعلى من السعر بيحسب الخصم', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const mri = svc(app.db, 'RAD-MRI');
    const hospital = prov(app.db, 'hospital');
    const now = new Date().toISOString();
    const reqIns = q.run(app.db, `INSERT INTO approval_requests
      (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
       unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?, 'approved', ?, 'member', ?, ?)`,
    'REQ-TEST-CLM-1', member.id, mri.id, hospital.id, 'رنين على المخ', 360000, 360000, 0, member.id, now, now);
    const ins = q.run(app.db, `INSERT INTO claims
      (claim_no, approval_request_id, member_id, provider_id, service_id, unit_price_piasters, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?, 'received', ?, ?)`,
    'CLM-TEST-0001', reqIns.lastId, member.id, hospital.id, mri.id, 360000, now, now);

    const empty = claimPricingBrief(app.db, ins.lastId);
    assert.equal(empty.advice.verdict, 'enter');
    assert.equal(empty.invoice, null);
    assert.ok(empty.reasons.some((r) => r.text.includes('لسه مفيش رقم فاتورة')));
    assert.ok(empty.reasons.every((r) => r.source && r.text));

    // فاتورة أعلى من السعر
    q.run(app.db, `UPDATE claims SET invoice_no = 'INV-TEST', invoice_amount_piasters = ? WHERE id = ?`, 410000, ins.lastId);
    const priced = claimPricingBrief(app.db, ins.lastId);
    assert.equal(priced.advice.verdict, 'price');
    const expected = computeClaim({
      invoicePiasters: 410000,
      contractPricePiasters: Number(priced.price.unitPrice),
      patientShareBps: priced.claim.patient_share_bps,
      patientShareCapPiasters: priced.claim.patient_share_cap_piasters,
      adminFeeBps: priced.claim.admin_fee_bps,
    });
    assert.equal(priced.estimate.netPayable, expected.netPayable);
    assert.equal(priced.estimate.patientShare, expected.patientShare);
    assert.ok(priced.reasons.some((r) => r.text.includes('أعلى من سعر الخدمة')));
    assert.ok(pricingAdviceText(priced).includes('[المصدر:'));
  } finally { await app.close(); }
});

test('مساعد الكليمز: نفس الخدمة اترفضت قبل كده عند نفس المقدم → مراجعة يدوية بسبب الرفض', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const surg = svc(app.db, 'SURG-APP');
    const hospital = prov(app.db, 'hospital');
    const rejected = q.get(app.db, `SELECT * FROM claims WHERE service_id = ? AND provider_id = ? AND status = 'rejected' LIMIT 1`,
      surg.id, hospital.id);
    assert.ok(rejected, 'البذور فيها مطالبة عملية مرفوضة');
    const now = new Date().toISOString();
    const reqIns = q.run(app.db, `INSERT INTO approval_requests
      (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
       unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?, 'approved', ?, 'member', ?, ?)`,
    'REQ-TEST-CLM-2', member.id, surg.id, hospital.id, 'استئصال زائدة', 1850000, 1850000, 0, member.id, now, now);
    const ins = q.run(app.db, `INSERT INTO claims
      (claim_no, approval_request_id, member_id, provider_id, service_id, unit_price_piasters, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?, 'received', ?, ?)`,
    'CLM-TEST-0002', reqIns.lastId, member.id, hospital.id, surg.id, 1850000, now, now);
    q.run(app.db, "UPDATE claims SET invoice_no = 'INV-T2', invoice_amount_piasters = 1850000 WHERE id = ?", ins.lastId);

    const brief = claimPricingBrief(app.db, ins.lastId);
    assert.equal(brief.advice.verdict, 'review');
    assert.ok(brief.history.rejections.length >= 1);
    assert.ok(brief.reasons.some((r) => r.tone === 'warn' && r.text.includes('مرفوضة سابقًا')));
  } finally { await app.close(); }
});

test('مساعد الكليمز: تجهيز الدفعة المجمعة بيفصل الجاهز عن المستبعد وبيقول السبب', async () => {
  const app = await boot();
  try {
    const hospital = prov(app.db, 'hospital');
    const brief = providerBatchBrief(app.db, hospital.id);
    assert.ok(brief.ready.length >= 1, 'لازم يكون فيه مطالبة محسوبة جاهزة للسداد');
    assert.ok(brief.excluded.length >= 1, 'لازم يكون فيه مطالبة مستبعدة');
    assert.ok(brief.ready.every((c) => ['calculated', 'partially_paid'].includes(c.status) && c.remaining > 0));
    assert.ok(brief.excluded.some((c) => c.reason.includes('مرفوضة')));
    assert.ok(brief.excluded.some((c) => c.reason.includes('مسددة بالكامل')));
    assert.ok(brief.excluded.every((c) => c.reason));
    // مقدم خدمة عنده مطالبة بانتظار التسعير
    const lab = q.get(app.db, "SELECT * FROM providers WHERE type = 'lab'");
    const labBrief = providerBatchBrief(app.db, lab.id);
    assert.ok(labBrief.excluded.some((c) => c.reason.includes('بانتظار التسعير')));
    const total = brief.ready.reduce((s, c) => s + c.remaining, 0);
    assert.equal(brief.total, total);
    const text = batchAdviceText(brief);
    assert.ok(text.includes('جاهز للسداد'));
    assert.ok(text.includes('مستبعد وليه'));
    assert.ok(text.includes('التنفيذ ليك'));
  } finally { await app.close(); }
});

test('مساعد الكليمز: الشاشات بتعرض الاقتراح، والمحادثة بتسجّله، والمشترك مايقدرش', async () => {
  const app = await boot();
  try {
    const hospital = prov(app.db, 'hospital');
    const claim = q.get(app.db, `SELECT * FROM claims WHERE provider_id = ? AND status IN ('received','calculated')
                                 ORDER BY id LIMIT 1`, hospital.id);

    const claimsClient = new Client(app.base);
    await claimsClient.login('claims@demo.local');

    const detail = await claimsClient.get(`/claims/${claim.id}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes('اقتراح المساعد — مدقّق'));
    assert.ok(detail.text.includes('الخطوات اللي بنيت عليها الاقتراح'));
    assert.ok(detail.text.includes('المصدر:'));

    const pay = await claimsClient.get(`/payments?provider=${hospital.id}`);
    assert.equal(pay.status, 200);
    assert.ok(pay.text.includes('اقتراح المساعد — مدقّق'));
    assert.ok(pay.text.includes('مطالبات مستبعدة وليه'));

    const assistant = await claimsClient.get('/assistant');
    assert.ok(assistant.text.includes('اقتراح تسعير مطالبة'));
    assert.ok(assistant.text.includes('تجهيز دفعة مجمعة'));

    const priced = await claimsClient.post('/assistant/actions/price-advise', { claim_id: String(claim.id) });
    assert.equal(priced.status, 303);
    const thread = await claimsClient.get(priced.location);
    assert.ok(thread.text.includes('الخطوات اللي بنيت عليها'));

    const batch = await claimsClient.post('/assistant/actions/batch-advise', { provider_id: String(hospital.id) });
    assert.equal(batch.status, 303);
    const thread2 = await claimsClient.get(batch.location);
    assert.ok(thread2.text.includes('مستبعد وليه'));

    // سؤال بكود المطالبة
    const asked = await claimsClient.post('/assistant/message', { body: `إيه رأيك في ${claim.claim_no}؟` });
    assert.equal(asked.status, 303);
    const after = await claimsClient.get(asked.location);
    assert.ok(after.text.includes('الاقتراح:'));

    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    assert.equal((await memberClient.post('/assistant/actions/price-advise', { claim_id: String(claim.id) })).status, 403);
  } finally { await app.close(); }
});
