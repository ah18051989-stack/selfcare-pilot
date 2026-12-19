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
    return { status: res.status, location: res.headers.get('location'), text };
  }
  async get(path) {
    const res = await this.raw(path);
    const m = res.text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return res;
  }
  async post(path, form) { return this.raw(path, { method: 'POST', form: { ...form, _csrf: this.csrf } }); }
  async login(email, password) { await this.get('/login'); return this.post('/login', { email, password }); }
}

test('المطالبة المجمعة: الكليمز بتعرض المجمعة بس، والمراحل إجرائية ← طبية ← مالية ← قفل، وبعد القفل مفيش تعديل', async () => {
  const app = await boot();
  try {
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const pending = q.all(app.db, `SELECT * FROM claims WHERE provider_id = ? AND batch_id IS NULL
      AND status IN ('received','calculated') ORDER BY id`, hospital.id);
    assert.ok(pending.length >= 1, 'محتاجين مطالبة واحدة على الأقل');
    pending.forEach((c) => confirmService(app.db, c.approval_request_id));

    const hosp = new Client(app.base);
    await hosp.login('hospital@demo.local', PROVIDER_PASSWORD);
    await hosp.get('/batches');
    const made = await hosp.post('/batches', { claim_ids: pending.slice(0, 1).map((c) => String(c.id)), note: 'باتش مراجعة' });
    assert.equal(made.status, 303);
    const batch = q.get(app.db, 'SELECT * FROM claim_batches ORDER BY id DESC LIMIT 1');
    assert.equal(batch.status, 'procedural', 'المطالبة المجمعة بتبدأ من المراجعة الإجرائية');

    const claimsDesk = new Client(app.base);
    await claimsDesk.login('claims@demo.local', PASSWORD);

    const list = await claimsDesk.get('/claims');
    assert.ok(list.text.includes(batch.batch_no), 'المطالبة المجمعة ظاهرة في الكليمز: ' + list.status + ' | ' + list.text.replace(/\s+/g, ' ').slice(0, 400));
    const batchPage = await claimsDesk.get('/claims/batch/' + batch.id);
    assert.equal(batchPage.status, 200);
    const invoiceNo = q.get(app.db, 'SELECT invoice_no FROM claims WHERE batch_id = ? ORDER BY batch_position', batch.id).invoice_no;
    assert.ok(batchPage.text.includes(invoiceNo), 'الفاتورة ظاهرة جوه المطالبة المجمعة');

    await claimsDesk.get('/claims/batch/' + batch.id); // بيقرأ الـcsrf من الفورم
    const skip = await claimsDesk.post('/claims/batch/' + batch.id + '/stage', { stage: 'closed' });
    assert.equal(skip.status, 409, 'مفيش قفل قبل المراجعة المالية');

    const toMedical = await claimsDesk.post('/claims/batch/' + batch.id + '/stage', { stage: 'medical' });
    assert.equal(toMedical.status, 303);
    assert.equal(q.get(app.db, 'SELECT status FROM claim_batches WHERE id = ?', batch.id).status, 'medical');
    assert.ok(q.get(app.db, 'SELECT procedural_reviewed_at FROM claim_batches WHERE id = ?', batch.id).procedural_reviewed_at, 'المراجعة الإجرائية اتسجلت');

    const toFinancial = await claimsDesk.post('/claims/batch/' + batch.id + '/stage', { stage: 'financial' });
    assert.equal(toFinancial.status, 303);
    assert.ok(q.get(app.db, 'SELECT medical_reviewed_at FROM claim_batches WHERE id = ?', batch.id).medical_reviewed_at);

    const toClosed = await claimsDesk.post('/claims/batch/' + batch.id + '/stage', { stage: 'closed' });
    assert.equal(toClosed.status, 303);
    const closed = q.get(app.db, 'SELECT * FROM claim_batches WHERE id = ?', batch.id);
    assert.equal(closed.status, 'closed');
    assert.ok(closed.financial_reviewed_at && closed.closed_at, 'المراجعة المالية والقفل اتسجلوا');

    const claim = q.get(app.db, 'SELECT * FROM claims WHERE batch_id = ? LIMIT 1', batch.id);
    const edit = await claimsDesk.post('/claims/' + claim.id + '/calculate', { invoice_no: 'X-1', invoice_amount: '100' });
    assert.equal(edit.status, 409, 'مفيش إعادة تسعير بعد قفل المراجعة المالية');
  } finally { await app.close(); }
});
