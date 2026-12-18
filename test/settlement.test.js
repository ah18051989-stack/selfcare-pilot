// اختبارات المطالبة المجمعة الشهرية: التوزيع، الفواتير، المراجعة، القفل، السداد، الإشعارات، وإعادة المراجعة
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  allocateAdminFee, batchTotals, settleInvoice, rereviewDeadline, REREVIEW_DAYS,
  maybeCloseBatch, refreshBatchTotals, batchLocked, computeBatch,
} from '../src/lib/settlement.js';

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

test('توزيع المصاريف الإدارية: بنسبة الصافي والباقي على أكبر فاتورة', () => {
  assert.deepEqual(allocateAdminFee([1000, 3000], 400), [100, 300]);
  assert.deepEqual(allocateAdminFee([1, 1, 1], 100), [34, 33, 33]);
  assert.deepEqual(allocateAdminFee([500], 0), [0]);
  assert.deepEqual(allocateAdminFee([], 100), []);
  assert.equal(allocateAdminFee([1000, 3000], 401).reduce((a, b) => a + b, 0), 401);
});

test('نافذة إعادة المراجعة 15 يوم من إشعار السداد', () => {
  assert.equal(REREVIEW_DAYS, 15);
  assert.equal(rereviewDeadline('2026-12-18T10:00:00Z'), '2027-01-02T10:00:00Z');
});

test('الباتش الشهري: فواتير لكل شركة، مراجعة، قفل، سداد على مستوى الفاتورة، وإشعارات', async () => {
  const app = await boot();
  try {
    const provider = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital' ORDER BY id LIMIT 1");
    const companies = q.all(app.db, 'SELECT * FROM companies ORDER BY id LIMIT 2');
    assert.ok(companies.length >= 1, 'the seed should have companies');

    const claimsAdmin = new Client(app.base);
    await claimsAdmin.login('claims@demo.local');

    // فتح باتش للشهر
    const open = await claimsAdmin.post('/settlement/batches', {
      period_year: '2026', period_month: '12', provider_id: String(provider.id),
    });
    assert.equal(open.status, 303);
    const batchId = Number(String(open.location).split('/').pop());
    assert.ok(batchId > 0);
    const batch = q.get(app.db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
    assert.equal(batch.period_year, 2026);
    assert.equal(batch.period_month, 12);
    assert.equal(batch.status, 'draft');

    // نفس الشهر تاني = نفس الباتش، مش باتش جديد
    const again = await claimsAdmin.post('/settlement/batches', {
      period_year: '2026', period_month: '12', provider_id: String(provider.id),
    });
    assert.equal(Number(String(again.location).split('/').pop()), batchId);
    assert.equal(Number(q.get(app.db, 'SELECT COUNT(*) AS n FROM claim_batches WHERE provider_id = ? AND period_year = 2026 AND period_month = 12', provider.id).n), 1);

    // فاتورتين إلكترونيتين، كل واحدة لشركة
    const inv1 = await claimsAdmin.post(`/settlement/${batchId}/invoices`, {
      invoice_no: 'EINV-001', invoice_date: '2026-12-15', company_id: String(companies[0].id), total: '1000',
    });
    assert.equal(inv1.status, 303);
    const inv2 = await claimsAdmin.post(`/settlement/${batchId}/invoices`, {
      invoice_no: 'EINV-002', invoice_date: '2026-12-16', company_id: String(companies[1] ? companies[1].id : companies[0].id), total: '3000',
    });
    assert.equal(inv2.status, 303);
    const invoices = q.all(app.db, 'SELECT * FROM batch_invoices WHERE batch_id = ? ORDER BY id', batchId);
    assert.equal(invoices.length, 2);

    // شارة "تم الرفع"
    const up = await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[0].id}/uploaded`, { uploaded: '1' });
    assert.equal(up.status, 303);
    const marked = q.get(app.db, 'SELECT * FROM batch_invoices WHERE id = ?', invoices[0].id);
    assert.equal(marked.uploaded, 1);
    assert.ok(marked.uploaded_by && marked.uploaded_at);

    // مطالبات جاهزة للربط
    const claims = q.all(app.db, `SELECT * FROM claims WHERE provider_id = ? AND batch_id IS NULL
                                  AND status IN ('received','calculated') ORDER BY id LIMIT 3`, provider.id);
    assert.ok(claims.length >= 1, 'the seed should have claims for the hospital');
    const halfCount = Math.max(1, Math.ceil(claims.length / 2));
    const firstBatch = claims.slice(0, halfCount);
    const secondBatch = claims.slice(halfCount);
    const attach = await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[0].id}/attach`, {
      claim_ids: firstBatch.map((c) => String(c.id)),
    });
    assert.equal(attach.status, 303);
    if (secondBatch.length) {
      const attach2 = await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[1].id}/attach`, {
        claim_ids: secondBatch.map((c) => String(c.id)),
      });
      assert.equal(attach2.status, 303);
    }
    const attached = q.all(app.db, 'SELECT * FROM claims WHERE batch_id = ?', batchId);
    assert.equal(attached.length, claims.length);
    assert.ok(attached.every((c) => c.batch_invoice_id === invoices[0].id || c.batch_invoice_id === invoices[1].id));

    const totals = batchTotals(app.db, batchId);
    assert.ok(totals.net > 0, 'the batch net should be positive');
    assert.equal(totals.paid, 0);

    // نسب مقدم الخدمة: 2% مصاريف إدارية و1% ضرائب على الصافي بعد خصم التعاقد والاستقطاعات
    q.run(app.db, 'UPDATE providers SET admin_fee_bps = 200, tax_bps = 100, contract_discount_bps = 1000 WHERE id = ?', provider.id);
    const calc = computeBatch(app.db, batchId);
    assert.ok(calc.gross > 0);
    assert.equal(calc.discount, calc.lines.reduce((s, l) => s + l.discount, 0));
    assert.equal(calc.net, calc.lines.reduce((s, l) => s + l.net, 0));
    assert.equal(calc.adminFee, Math.round((calc.net * 200) / 10000));
    assert.equal(calc.tax, Math.round((calc.net * 100) / 10000));
    assert.equal(calc.payable, calc.net - calc.adminFee - calc.tax);
    assert.ok(calc.payable < calc.gross, 'fees and discount must lower what the provider gets');
    const afterFee = refreshBatchTotals(app.db, batchId);
    assert.equal(afterFee.admin_fee_piasters, calc.adminFee + calc.tax);

    // المراجعة الطبية لكل فاتورة، وبعدها المالية: القفل لما آخر فاتورة تتأكد
    for (const inv of invoices) {
      const med = await claimsAdmin.post(`/settlement/${batchId}/invoices/${inv.id}/review`, { kind: 'medical' });
      assert.equal(med.status, 303);
    }
    const firstFin = await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[0].id}/review`, { kind: 'financial' });
    assert.equal(firstFin.status, 303);
    assert.equal(q.get(app.db, 'SELECT status FROM claim_batches WHERE id = ?', batchId).status, 'medical_reviewed',
      'the batch must not close while another invoice is not financially reviewed');
    const lastFin = await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[1].id}/review`, { kind: 'financial' });
    assert.equal(lastFin.status, 303);
    const closed = q.get(app.db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.reviewed_badge, 1);
    assert.ok(closed.closed_at);
    assert.ok(batchLocked(closed));

    // الباتش المقفول يمنع إضافة فواتير
    const blocked = await claimsAdmin.post(`/settlement/${batchId}/invoices`, {
      invoice_no: 'EINV-003', invoice_date: '2026-12-20', total: '10',
    });
    assert.equal(blocked.status, 400);

    // السداد على مستوى الفاتورة: جزء من الفاتورة الأولى
    const invoiceRow = batchTotals(app.db, batchId).rows.find((r) => r.invoice.id === invoices[0].id);
    const part = Math.max(1, Math.floor(invoiceRow.remaining / 2));
    const pay1 = await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[0].id}/settle`, {
      amount: (part / 100).toFixed(2), method: 'bank_transfer', reference: 'TRX-1',
    });
    assert.equal(pay1.status, 303);
    const notices = q.all(app.db, 'SELECT * FROM settlement_notices WHERE batch_id = ? ORDER BY id', batchId);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].paid_piasters, part);
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS n FROM settlement_notice_lines WHERE notice_id = ?', notices[0].id).n >= 1);
    const half = batchTotals(app.db, batchId);
    assert.equal(half.paid, part);
    assert.ok(half.remaining > 0);

    // سداد باقي الفاتورة الأولى كامل، والثانية تسيب
    const rest = half.rows.find((r) => r.invoice.id === invoices[0].id).remaining;
    const pay2 = await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[0].id}/settle`, {
      amount: (rest / 100).toFixed(2), method: 'cheque', reference: 'CHQ-9',
    });
    assert.equal(pay2.status, 303);
    const afterFirst = batchTotals(app.db, batchId);
    assert.equal(afterFirst.rows.find((r) => r.invoice.id === invoices[0].id).remaining, 0);
    assert.ok(afterFirst.rows.find((r) => r.invoice.id === invoices[1].id).remaining > 0,
      'the second invoice stays unpaid');

    // إشعار خصم وإشعار خصم ضريبي منفصل
    const ded = await claimsAdmin.post(`/settlement/${batchId}/deductions`, { kind: 'contract_discount', amount: '50', note: 'Contract discount' });
    assert.equal(ded.status, 303);
    const tax = await claimsAdmin.post(`/settlement/${batchId}/tax-deductions`, { amount: '25', rate: '14', reference: 'TAX-1' });
    assert.equal(tax.status, 303);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS n FROM deduction_notices WHERE batch_id = ?', batchId).n, 1);
    const taxRow = q.get(app.db, 'SELECT * FROM tax_deduction_notices WHERE batch_id = ?', batchId);
    assert.equal(taxRow.amount_piasters, 2500);
    assert.equal(taxRow.rate_bp, 1400);
    const refreshed = refreshBatchTotals(app.db, batchId);
    assert.ok(refreshed.net_piasters < refreshed.subtotal_piasters, 'deductions must lower the net');

    // إعادة مراجعة داخل النافذة
    const rr = await claimsAdmin.post(`/settlement/${batchId}/rereview`, {
      claim_ids: String(attached[0].id), reason: 'Partial deduction disputed',
    });
    assert.equal(rr.status, 303);
    const request = q.get(app.db, 'SELECT * FROM rereview_requests WHERE batch_id = ?', batchId);
    assert.equal(request.status, 'open');
    assert.ok(request.due_at);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS n FROM rereview_items WHERE request_id = ?', request.id).n, 1);

    // نافذة منتهية = رفض الطلب
    q.run(app.db, "UPDATE settlement_notices SET paid_at = '2026-01-01T00:00:00Z' WHERE batch_id = ?", batchId);
    const late = await claimsAdmin.post(`/settlement/${batchId}/rereview`, { claim_ids: String(attached[0].id), reason: 'too late' });
    assert.equal(late.status, 400);

    // الباتش المسدد بالكامل: حالة settled لما كل الفواتير تتسدد
    const secondRest = batchTotals(app.db, batchId).rows.find((r) => r.invoice.id === invoices[1].id).remaining;
    await claimsAdmin.post(`/settlement/${batchId}/invoices/${invoices[1].id}/settle`, {
      amount: (secondRest / 100).toFixed(2), method: 'bank_transfer', reference: 'TRX-2',
    });
    const settled = refreshBatchTotals(app.db, batchId);
    assert.equal(settled.status, 'settled');
  } finally { await app.close(); }
});

test('مقدم الخدمة يشوف باتشاته بس، والباتش مالوش وصول من غير صلاحية', async () => {
  const app = await boot();
  try {
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital' ORDER BY id LIMIT 1");
    const other = q.get(app.db, "SELECT * FROM providers WHERE id <> ? ORDER BY id LIMIT 1", hospital.id);
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const made = await admin.post('/settlement/batches', { period_year: '2026', period_month: '11', provider_id: String(hospital.id) });
    const batchId = Number(String(made.location).split('/').pop());

    const providerClient = new Client(app.base);
    await providerClient.login('hospital@demo.local', 'Provider@2026');
    const own = await providerClient.get(`/settlement/${batchId}`);
    assert.equal(own.status, 200);

    const outsider = new Client(app.base);
    await outsider.login('member@demo.local');
    const denied = await outsider.get(`/settlement/${batchId}`);
    assert.equal(denied.status, 403);
    assert.ok(other, 'there is another provider in the seed');
  } finally { await app.close(); }
});
