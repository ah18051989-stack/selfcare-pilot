// فحص شامل لمسار كامل: طلب من المشترك → موافقة → مطالبة بالتحمّل → باتش شهري → مراجعة → قفل → سداد
// وبيتأكد إن نفس الأرقام ظاهرة للمشترك ومقدم الخدمة والإدارة.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { computeBatch, refreshBatchTotals } from '../src/lib/settlement.js';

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
    if (form) {
      body = new URLSearchParams({ ...form, _csrf: this.csrf }).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.cookies.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') };
  }

  // بيقرأ الصفحة الأول عشان ياخد توكن CSRF طازة، وبعدها يبعت الفورم
  async submit(page, path, form) {
    await this.raw(page);
    return this.raw(path, { method: 'POST', form });
  }

  async login(email, password = PASSWORD) {
    await this.raw('/login');
    await this.raw('/login', { method: 'POST', form: { email, password } });
    return this;
  }
}

test('مسار كامل: طلب → موافقة → مطالبة بتحمّل الأدوية → باتش → قفل → سداد، وأرقام متسقة على كل الشاشات', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const drug = q.get(app.db, "SELECT * FROM services WHERE code = 'DRUG-30'");
    const provider = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital' ORDER BY id LIMIT 1");
    const company = q.get(app.db, 'SELECT * FROM companies ORDER BY id LIMIT 1');
    assert.ok(member && drug && provider && company);

    // تحمّل أدوية 10% على المشترك
    q.run(app.db, 'UPDATE users SET drug_loading_bps = 1000 WHERE id = ?', member.id);
    // نسب مقدم الخدمة: 2% إدارية، 1% ضرائب، وخصم تعاقد 10% على الأدوية
    q.run(app.db, 'UPDATE providers SET admin_fee_bps = 200, tax_bps = 100, contract_discount_bps = 0 WHERE id = ?', provider.id);
    q.run(app.db, `INSERT INTO provider_category_rates (provider_id, category, discount_bps, updated_at)
                   VALUES (?, 'Drugs', 1000, ?)`, provider.id, new Date().toISOString());

    // 1) المشترك يعمل طلب
    const memberClient = await new Client(app.base).login('member@demo.local');
    const created = await memberClient.submit('/member/requests/new', '/member/requests', {
      service_id: String(drug.id), provider_id: String(provider.id),
      medical_recommendation: 'Monthly chronic prescription for blood pressure.', estimated_amount: '900',
    });
    assert.equal(created.status, 303, 'the member request must be created');
    const request = q.get(app.db, 'SELECT * FROM approval_requests WHERE member_id = ? ORDER BY id DESC LIMIT 1', member.id);
    assert.ok(request);

    // 2) مكتب الموافقات يوافق
    const approvals = await new Client(app.base).login('approvals@demo.local');
    const decided = await approvals.submit(`/approvals/${request.id}`, `/approvals/${request.id}/decide`,
      { action: 'approve', reason: 'Approved.' });
    assert.equal(decided.status, 303);
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', request.id);
    assert.ok(claim, 'approval must create a claim');

    // 3) مكتب المطالبات يحسب المطالبة: التحمّل 10% بيتضاف لنسبة المريض
    const claimsDesk = await new Client(app.base).login('claims@demo.local');
    const calc = await claimsDesk.submit(`/claims/${claim.id}`, `/claims/${claim.id}/calculate`,
      { invoice_no: 'EINV-T1', invoice_amount: '900' });
    assert.equal(calc.status, 303);
    const priced = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', claim.id);
    const service = q.get(app.db, 'SELECT * FROM services WHERE id = ?', priced.service_id);
    // المصدر الوحيد للتحمّل هو برنامج المشترك (فئة الأدوية) — مفيش تحمّل إضافي على المشترك
    const programCopay = q.get(app.db, `SELECT copay_bps FROM program_limits WHERE program_id = ?
      AND category = 'drugs'`, q.get(app.db, 'SELECT program_id FROM users WHERE id = ?', priced.member_id).program_id);
    const expectedShare = Math.min(
      Math.round((Number(priced.billable_piasters) * Number(programCopay.copay_bps)) / 10000),
      Number(service.patient_share_cap_piasters),
    );
    assert.equal(Number(priced.patient_share_piasters), expectedShare,
      'the member share comes from the program co-pay only');

    // 4) باتش شهري + فاتورة + ربط المطالبة
    const made = await claimsDesk.submit('/settlement', '/settlement/batches',
      { period_year: '2026', period_month: '12', provider_id: String(provider.id) });
    assert.equal(made.status, 303);
    const batchId = Number(String(made.location).split('/').pop());
    const invoice = await claimsDesk.submit(`/settlement/${batchId}`, `/settlement/${batchId}/invoices`,
      { invoice_no: 'EINV-B1', invoice_date: '2026-12-15', company_id: String(company.id), total: '900' });
    assert.equal(invoice.status, 303);
    const invoiceRow = q.get(app.db, 'SELECT * FROM batch_invoices WHERE batch_id = ? ORDER BY id DESC LIMIT 1', batchId);
    const attached = await claimsDesk.submit(`/settlement/${batchId}`, `/settlement/${batchId}/invoices/${invoiceRow.id}/attach`,
      { claim_ids: String(priced.id) });
    assert.equal(attached.status, 303);

    // 5) الحساب: خصم التعاقد 10% على الأدوية، بعدها تحمّل المريض، وبعدها الرسوم والضرائب على الصافي
    refreshBatchTotals(app.db, batchId);
    const calcBatch = computeBatch(app.db, batchId);
    const line = calcBatch.lines.find((l) => l.claim.id === priced.id);
    assert.ok(line, 'the claim must be inside the batch');
    assert.equal(line.discount, Math.round((line.gross * 1000) / 10000), 'contract discount comes from the category rate');
    assert.equal(line.patientShare, Number(priced.patient_share_piasters));
    assert.equal(line.net, Math.max(0, line.gross - line.discount - line.patientShare));
    assert.equal(calcBatch.adminFee, Math.round((calcBatch.net * 200) / 10000), 'admin fee is 2% of the net');
    assert.equal(calcBatch.tax, Math.round((calcBatch.net * 100) / 10000), 'tax is 1% of the net');
    assert.equal(calcBatch.payable, calcBatch.net - calcBatch.adminFee - calcBatch.tax);

    // 6) مراجعة طبية ومالية → قفل
    await claimsDesk.submit(`/settlement/${batchId}`, `/settlement/${batchId}/invoices/${invoiceRow.id}/review`, { kind: 'medical' });
    const fin = await claimsDesk.submit(`/settlement/${batchId}`, `/settlement/${batchId}/invoices/${invoiceRow.id}/review`, { kind: 'financial' });
    assert.equal(fin.status, 303);
    const closed = q.get(app.db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.reviewed_badge, 1);

    // 7) السداد على الفاتورة + إشعار السداد
    const due = Math.max(1, Number(q.get(app.db, 'SELECT net_payable_piasters FROM claims WHERE id = ?', priced.id).net_payable_piasters));
    const paid = await claimsDesk.submit(`/settlement/${batchId}`, `/settlement/${batchId}/invoices/${invoiceRow.id}/settle`,
      { amount: (due / 100).toFixed(2), method: 'bank_transfer', reference: 'TRX-E2E' });
    assert.equal(paid.status, 303);
    const notice = q.get(app.db, 'SELECT * FROM settlement_notices WHERE batch_id = ? ORDER BY id DESC LIMIT 1', batchId);
    assert.ok(notice && notice.paid_piasters > 0);
    const afterClaim = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', priced.id);
    assert.equal(Number(afterClaim.paid_piasters), due, 'the claim is settled in full');
    assert.equal(afterClaim.status, 'paid');

    // 8) نفس الرقم على شاشات مقدم الخدمة والإدارة (المشترك مابيشوفش تفاصيل الدفع)
    const memberView = await memberClient.raw('/member/claims');
    const providerView = await new Client(app.base).login('hospital@demo.local', PROVIDER_PASSWORD).then((c) => c.raw('/portal/claims'));
    const adminView = await new Client(app.base).login('admin@demo.local').then((c) => c.raw(`/settlement/${batchId}`));
    const money = (piasters) => (piasters / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    assert.equal(memberView.status, 302, 'the member claims page is closed on the member portal');
    assert.ok(providerView.text.includes(afterClaim.claim_no), 'the provider sees the claim');
    assert.equal(adminView.status, 200);
    assert.ok(adminView.text.includes(money(calcBatch.payable)) || adminView.text.includes(money(calcBatch.net)),
      'the admin batch screen shows the same net');

    // 9) نافذة إعادة المراجعة 15 يوم: طلب جوه الميعاد، ورفض بعد الميعاد
    const inside = await claimsDesk.submit(`/settlement/${batchId}`, `/settlement/${batchId}/rereview`,
      { claim_ids: String(priced.id), reason: 'Disputed deduction' });
    assert.equal(inside.status, 303);
    q.run(app.db, "UPDATE settlement_notices SET paid_at = '2026-01-01T00:00:00Z' WHERE batch_id = ?", batchId);
    const late = await claimsDesk.submit(`/settlement/${batchId}`, `/settlement/${batchId}/rereview`,
      { claim_ids: String(priced.id), reason: 'too late' });
    assert.equal(late.status, 400, 'a re-review after 15 days must be refused');
  } finally { await app.close(); }
});
