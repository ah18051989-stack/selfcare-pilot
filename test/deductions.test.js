import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

// تأكيد المشترك للخدمة قبل ما المطالبة تدخل دفعة أو تتقفل أو تتدفع (القفل على السيرفر)
const confirmService = (db, approvalRequestId) => q.run(db, `UPDATE approval_requests
  SET delivered_at = COALESCE(delivered_at, '2026-01-01T00:00:00Z'),
      member_confirmed_at = COALESCE(member_confirmed_at, '2026-01-01T00:00:00Z')
  WHERE id = ?`, approvalRequestId);


const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }
  cookieHeader() { return [...this.cookies].map(([k, v]) => k + '=' + v).join('; '); }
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
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    this.absorb(res);
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  async get(path) { return this.raw(path); }
  async post(path, form) { return this.raw(path, { method: 'POST', form: { ...form, _csrf: this.csrf } }); }
  async login(email, password) { await this.get('/login'); return this.post('/login', { email, password }); }
}

test('الاستقطاع: إشعار لمقدم الخدمة، رفض بسبب، قرار كليمز برد جزء، ورصيد المشترك مالوش دخل', async () => {
  const app = await boot();
  try {
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const pending = q.all(app.db, `SELECT * FROM claims WHERE provider_id = ? AND batch_id IS NULL
      AND status IN ('received','calculated') ORDER BY id`, hospital.id);
    assert.ok(pending.length >= 1);
    pending.forEach((c) => confirmService(app.db, c.approval_request_id));

    const hosp = new Client(app.base);
    await hosp.login('hospital@demo.local', PROVIDER_PASSWORD);
    await hosp.get('/batches');
    assert.equal((await hosp.post('/batches', { claim_ids: String(pending[0].id), note: 'باتش استقطاع' })).status, 303);
    const batch = q.get(app.db, 'SELECT * FROM claim_batches ORDER BY id DESC LIMIT 1');
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE batch_id = ? LIMIT 1', batch.id);

    const desk = new Client(app.base);
    await desk.login('claims@demo.local', PASSWORD);

    // تسعير ثم قفل المطالبة: بقت تحت السداد
    await desk.get('/claims/' + claim.id);
    if (!claim.invoice_amount_piasters) {
      await desk.post('/claims/' + claim.id + '/calculate', { invoice_no: claim.invoice_no || 'INV-1', invoice_amount: '120' });
    }
    await desk.get('/claims/batch/' + batch.id);
    for (const stage of ['medical', 'financial', 'closed']) {
      assert.equal((await desk.post('/claims/batch/' + batch.id + '/stage', { stage })).status, 303);
    }
    assert.ok(q.get(app.db, 'SELECT under_payment_at FROM claim_batches WHERE id = ?', batch.id).under_payment_at, 'المطالبة بقت تحت السداد');

    const ledgerBefore = q.get(app.db, 'SELECT COUNT(*) AS n FROM member_ledger').n;

    // استقطاع طبي: بيستنى رد مقدم الخدمة
    await desk.get('/claims/batch/' + batch.id);
    const added = await desk.post('/claims/batch/' + batch.id + '/deductions', {
      claim_id: String(claim.id), category: 'medical', amount: '100', reason: 'تقرير طبي غير كافٍ',
    });
    assert.equal(added.status, 303);
    const deduction = q.get(app.db, 'SELECT * FROM claim_deductions WHERE batch_id = ?', batch.id);
    assert.equal(deduction.status, 'with_provider');
    assert.ok(q.get(app.db, "SELECT id FROM notifications WHERE title LIKE '%استقطاع%' ORDER BY id DESC LIMIT 1"), 'مقدم الخدمة اتوصله إشعار');

    // مقدم الخدمة بيرفض ويوم يرد على السبب
    await hosp.get('/batches/' + batch.id);
    const noReason = await hosp.post(`/batches/${batch.id}/deductions/${deduction.id}/respond`, { action: 'reject', response: '' });
    assert.equal(noReason.status, 400, 'الرفض من غير رد مرفوض');
    const rejected = await hosp.post(`/batches/${batch.id}/deductions/${deduction.id}/respond`, {
      action: 'reject', response: 'التقرير الطبي مرفق وفيه التشخيص الكامل',
    });
    assert.equal(rejected.status, 303);
    assert.equal(q.get(app.db, 'SELECT status FROM claim_deductions WHERE id = ?', deduction.id).status, 'with_claims');

    // الكليمز بترد جزء وتسيب جزء
    await desk.get('/claims/batch/' + batch.id);
    const decided = await desk.post(`/claims/batch/${batch.id}/deductions/${deduction.id}/decide`, {
      decision: 'partial', refund_amount: '40', note: 'قبلنا 40 وسيبنا 60',
    });
    assert.equal(decided.status, 303);
    const after = q.get(app.db, 'SELECT * FROM claim_deductions WHERE id = ?', deduction.id);
    assert.equal(after.status, 'partially_refunded');
    assert.equal(Number(after.refund_piasters), 4000);
    const totals = q.get(app.db, 'SELECT * FROM claim_batches WHERE id = ?', batch.id);
    assert.equal(Number(totals.notice_piasters), 6000, 'إشعار الخصم = الباقي');
    assert.equal(Number(totals.refunded_piasters), 4000, 'المبلغ المردود');
    assert.equal(totals.deduction_status, 'settled');

    // رصيد المشترك مالمسوش: مفيش أي حركة جديدة
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS n FROM member_ledger').n, ledgerBefore, 'الاستقطاع مابيكتبش في رصيد المشترك');
  } finally { await app.close(); }
});
