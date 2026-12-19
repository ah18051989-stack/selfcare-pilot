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
    for (const c of (res.headers.getSetCookie?.() || [])) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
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
  async get(p) { return this.raw(p); }
  async post(p, form) { return this.raw(p, { method: 'POST', form: { ...form, _csrf: this.csrf } }); }
  async login(email, password) { await this.get('/login'); return this.post('/login', { email, password }); }
}

test('مقدم الخدمة مايقفلش الخدمة غير بعد تأكيد المشترك، والدورة 60 يوم من تاريخ إرسال المطالبة مع استعجال للشبكة', async () => {
  const app = await boot();
  try {
    // ===== 1) قفل الخدمة بعد تأكيد المشترك =====
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const reqRow = q.get(app.db, `SELECT ar.* FROM approval_requests ar JOIN services s ON s.id = ar.service_id
                                 WHERE ar.provider_id = ? AND s.category IN ('Surgery','Physiotherapy','Immunology')
                                   AND ar.status = 'approved' AND ar.delivered_at IS NULL AND ar.received_at IS NULL LIMIT 1`, hospital.id);
    assert.ok(reqRow, 'محتاجين طلب موافق عليه المستشفى ينفذه');
    const provider = new Client(app.base);
    await provider.login('hospital@demo.local', PROVIDER_PASSWORD);
    await provider.get('/perform?member=' + reqRow.member_id);

    const before = await provider.post('/perform/' + reqRow.id + '/deliver', {});
    assert.equal(before.status, 409, 'مفيش قفل قبل تأكيد المشترك');

    // المشترك بيأكد الاستلام بعد الحجز
    await provider.get('/perform?member=' + reqRow.member_id);
    const received = await provider.post('/perform/' + reqRow.id + '/receive', {});
    assert.ok([302, 303].includes(received.status), 'received ' + received.status);

    const member = new Client(app.base);
    await member.login('member@demo.local', PASSWORD);
    await member.get('/member/services');
    const confirm = await member.post('/member/services/' + reqRow.id + '/confirm', {});
    assert.ok([302, 303].includes(confirm.status), `المشترك أكد الاستلام (${confirm.status})`);

    const after = await provider.post('/perform/' + reqRow.id + '/deliver', {});
    assert.ok([302, 303].includes(after.status), 'بعد تأكيد المشترك مقدم الخدمة يقدر يقفل ' + after.status);
    assert.ok(q.get(app.db, 'SELECT delivered_at FROM approval_requests WHERE id = ?', reqRow.id).delivered_at);

    // ===== 2) دورة السداد 60 يوم من تاريخ الإرسال + الاستعجال للشبكة =====
    assert.equal(Number(hospital.settlement_days), 60, 'كل العقود الحالية 60 يوم');

    const hosp = new Client(app.base);
    await hosp.login('hospital@demo.local', PROVIDER_PASSWORD);
    let batch = q.get(app.db, 'SELECT * FROM claim_batches WHERE provider_id = ? AND period_year IS NULL ORDER BY id DESC LIMIT 1', hospital.id);
    if (!batch) {
      const pending = q.all(app.db, `SELECT * FROM claims WHERE provider_id = ? AND batch_id IS NULL
        AND status IN ('received','calculated') ORDER BY id LIMIT 2`, hospital.id);
      assert.ok(pending.length, 'محتاجين مطالبة جاهزة للباتش');
      pending.forEach((c) => confirmService(app.db, c.approval_request_id));
      await hosp.get('/batches');
      const made = await hosp.post('/batches', { claim_ids: pending.map((c) => String(c.id)).join(','), note: 'دورة سداد' });
      assert.ok([302, 303].includes(made.status), 'batch made ' + made.status);
      batch = q.get(app.db, 'SELECT * FROM claim_batches WHERE provider_id = ? AND period_year IS NULL ORDER BY id DESC LIMIT 1', hospital.id);
    }
    assert.ok(batch, 'محتاجين مطالبة مجمعة للمستشفى');

    const page = await hosp.get('/settlement');
    assert.equal(page.status, 200);
    const due = new Date(new Date(batch.created_at).getTime() + 60 * 86400000).toISOString().slice(0, 10);
    assert.ok(page.text.includes(due), `تاريخ الاستحقاق محسوب من تاريخ الإرسال (${due})`);

    // قبل انتهاء المدة: مفيش استعجال
    const early = await hosp.post('/settlement/' + batch.id + '/escalate', { note: 'بدري' });
    assert.equal(early.status, 409);

    // بنرجّع تاريخ الإرسال 70 يوم لورا: بقى متأخر
    const old = new Date(Date.now() - 70 * 86400000).toISOString();
    q.run(app.db, 'UPDATE claim_batches SET created_at = ? WHERE id = ?', old, batch.id);
    const late = await hosp.post('/settlement/' + batch.id + '/escalate', { note: 'متأخر 70 يوم' });
    assert.ok([302, 303].includes(late.status), 'escalate ' + late.status);

    const esc = q.get(app.db, 'SELECT * FROM settlement_escalations WHERE batch_id = ?', batch.id);
    assert.ok(esc, 'الاستعجال اتسجل');
    assert.equal(esc.status, 'open');
    assert.equal(Number(esc.overdue_days), 10, 'عدد أيام التأخير عن الميعاد = 10 (70 - 60)');

    // الشبكة الطبية بتشوف الاستعجال في طابورها
    const admin = new Client(app.base);
    await admin.login('admin@demo.local', PASSWORD);
    const queue = await admin.get('/settlement');
    assert.ok(queue.text.includes(batch.batch_no), 'الاستعجال ظاهر عند الشبكة');
    assert.ok(queue.text.includes(hospital.name), 'اسم مقدم الخدمة ظاهر');
  } finally { await app.close(); }
});
