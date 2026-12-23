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
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    db,
    base,
    close: () => new Promise((r) => server.close(r)),
  };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }

  cookieHeader() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }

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
    if (form) {
      body = new URLSearchParams(form).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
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

  async post(path, form = {}) {
    if (!this.csrf) await this.get('/');
    const payload = { _csrf: this.csrf, ...form };
    const res = await this.raw(path, { method: 'POST', form: payload });
    const m = res.text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return res;
  }

  async login(email, password = PASSWORD) {
    await this.get('/login');
    const res = await this.post('/login', { email, password });
    if (res.status === 302 && res.location) await this.get(res.location);
    return res;
  }
}

const newRequest = (client, { serviceId, providerId, amount, rec = 'توصية طبية للتجربة: ألم مستمر ومحتاج فحص.' }) =>
  client.post('/member/requests', {
    service_id: String(serviceId),
    provider_id: String(providerId),
    medical_recommendation: rec,
    estimated_amount: String(amount),
  });

test('البذور: بيانات تجريبية واسعة (شركتين، 3 وثائق، 4 برامج، مشتركين ومقدمين وطلبات ومطالبات)', async () => {
  const app = await boot();
  try {
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM users').c >= 10);
    assert.ok(q.get(app.db, "SELECT COUNT(*) AS c FROM users WHERE email = 'ahmed@demo.local' AND role = 'admin'").c === 1,
      'the primary admin account must exist');
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM companies').c >= 2, 'شركتين على الأقل');
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM policies').c >= 3, '3 وثائق على الأقل');
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM policy_programs').c >= 4, '4 برامج على الأقل');
    assert.ok(q.get(app.db, "SELECT COUNT(*) AS c FROM users WHERE role = 'member'").c >= 25, '25 مشترك على الأقل');
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM providers').c >= 10, '10 مقدمين على الأقل');
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM providers WHERE type = ?', 'doctor').c >= 2);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM users WHERE role = ?', 'provider').c, 4);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM services').c, 12);
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c >= 60, '60 موافقة على الأقل');
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM claims').c >= 40, '40 مطالبة على الأقل');
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM claims WHERE invoice_no IS NULL').c, 0, 'مفيش مطالبة بدون رقم فاتورة');
    assert.equal(q.get(app.db, "SELECT COUNT(*) AS c FROM users WHERE role = 'member' AND program_id IS NULL").c, 0, 'كل مشترك على برنامج');
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM services WHERE patient_share_bps > 0').c, 0, 'مفيش تحمّل مسجل على الخدمة');
    assert.ok(q.get(app.db, 'SELECT COUNT(*) AS c FROM price_list_items').c >= 10);
    const statuses = q.all(app.db, 'SELECT DISTINCT status FROM approval_requests').map((r) => r.status).sort();
    assert.deepEqual(statuses, ['approved', 'documents_requested', 'pending', 'rejected']);
    const claimStatuses = q.all(app.db, 'SELECT DISTINCT status FROM claims').map((r) => r.status).sort();
    assert.deepEqual(claimStatuses, ['calculated', 'paid', 'partially_paid', 'received', 'rejected']);
  } finally { await app.close(); }
});

test('الدخول: كلمة مرور غلط ترفض، والصحيحة تدخل وتوجّه حسب الدور', async () => {
  const app = await boot();
  try {
    const bad = new Client(app.base);
    const r1 = await bad.login('member@demo.local', 'wrong-password');
    assert.equal(r1.status, 401);
    assert.equal(bad.cookies.size, 0);

    for (const [mail, home] of [['admin@demo.local', '/admin'], ['approvals@demo.local', '/approvals'], ['claims@demo.local', '/claims'], ['member@demo.local', '/member']]) {
      const c = new Client(app.base);
      const r = await c.login(mail);
      assert.equal(r.status, 302, `${mail} login`);
      assert.equal(r.location, home);
      const root = await c.get('/');
      assert.equal(root.location, home);
      const page = await c.get(home);
      assert.equal(page.status, 200, `${mail} home`);
    }

    for (const [mail, home] of [['hospital@demo.local', '/portal'], ['doctor.ortho@demo.local', '/portal'], ['doctor.internal@demo.local', '/portal']]) {
      const c = new Client(app.base);
      const r = await c.login(mail, PROVIDER_PASSWORD);
      assert.equal(r.status, 302, `${mail} login`);
      assert.equal(r.location, home);
      const page = await c.get(home);
      assert.equal(page.status, 200, `${mail} home`);
    }
  } finally { await app.close(); }
});

test('صلاحيات: كل دور يشوف شغله بس، والزائر بيترحّل للدخول', async () => {
  const app = await boot();
  try {
    const anon = new Client(app.base);
    const r = await anon.get('/member');
    assert.equal(r.status, 302);
    assert.match(r.location, /^\/login/);

    const member = new Client(app.base);
    await member.login('member@demo.local');
    assert.equal((await member.get('/approvals')).status, 403);
    assert.equal((await member.get('/claims')).status, 403);
    assert.equal((await member.get('/admin')).status, 403);

    const claims = new Client(app.base);
    await claims.login('claims@demo.local');
    assert.equal((await claims.get('/member')).status, 403);
    assert.equal((await claims.get('/approvals')).status, 403);

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    assert.equal((await approvals.get('/claims')).status, 403);

    // مقدم خدمة: يشوف بوابته بس
    const provider = new Client(app.base);
    await provider.login('hospital@demo.local', PROVIDER_PASSWORD);
    assert.equal((await provider.get('/member')).status, 403);
    assert.equal((await provider.get('/approvals')).status, 403);
    assert.equal((await provider.get('/claims')).status, 403);
    assert.equal((await provider.get('/admin')).status, 403);
    assert.equal((await provider.get('/portal')).status, 200);
    assert.equal((await provider.get('/portal/requests')).status, 200);
    assert.equal((await provider.get('/portal/claims')).status, 200);
    assert.equal((await provider.get('/portal/prices')).status, 200);

    // المشترك مش بيشوف بوابة مقدمي الخدمة
    const member2 = new Client(app.base);
    await member2.login('member@demo.local');
    assert.equal((await member2.get('/portal')).status, 403);
  } finally { await app.close(); }
});

test('القائمة الجانبية: بنود كل دور حسب صلاحيته', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const memberPage = await member.get('/member');
    assert.ok(memberPage.text.includes('sidebar'));
    assert.ok(memberPage.text.includes('href="/member/requests/new"'));
    assert.ok(!memberPage.text.includes('href="/admin/providers"'));

    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const adminPage = await admin.get('/admin');
    for (const href of ['/admin/users', '/admin/providers', '/admin/prices', '/admin/services', '/admin/audit']) {
      assert.ok(adminPage.text.includes(`href="${href}"`), `sidebar ${href}`);
    }
    assert.ok(!adminPage.text.includes('href="/member/requests/new"'));

    const provider = new Client(app.base);
    await provider.login('hospital@demo.local', PROVIDER_PASSWORD);
    const portalPage = await provider.get('/portal');
    for (const href of ['/portal/requests', '/portal/claims', '/portal/prices']) {
      assert.ok(portalPage.text.includes(`href="${href}"`), `sidebar ${href}`);
    }
    assert.ok(!portalPage.text.includes('href="/admin/prices"'));
  } finally { await app.close(); }
});

test('قائمة الأسعار: سعر مقدم الخدمة بيتحسب في الموافقة والمطالبة', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const mri = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'");
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    // سعر التعاقد 3500، سعر المستشفى 3600
    const created = await newRequest(member, { serviceId: mri.id, providerId: hospital.id, amount: '3700' });
    assert.equal(created.status, 303);
    const rid = Number(created.location.split('/').pop());
    const row = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', rid);
    assert.equal(row.unit_price_piasters, 360000);
    // 3700 على سعر 3600: محتسب 3600، تحمل 20% = 720 (سقف 500) => 50000
    assert.equal(row.patient_share_estimate_piasters, 50000);

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const detail = await approvals.get(`/approvals/${rid}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes('3,600.00'));

    // تغيير سعر مقدم الخدمة من المسؤول بيغيّر الطلبات الجديدة بس
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const setPrice = await admin.post('/admin/prices', { provider_id: String(hospital.id), service_id: String(mri.id), price: '3900' });
    assert.equal(setPrice.status, 303);
    const item = q.get(app.db, 'SELECT * FROM price_list_items WHERE provider_id = ? AND service_id = ?', hospital.id, mri.id);
    assert.equal(item.price_piasters, 390000);

    const again = await newRequest(member, { serviceId: mri.id, providerId: hospital.id, amount: '3700' });
    const rid2 = Number(again.location.split('/').pop());
    assert.equal(q.get(app.db, 'SELECT unit_price_piasters FROM approval_requests WHERE id = ?', rid2).unit_price_piasters, 390000);
    assert.equal(q.get(app.db, 'SELECT unit_price_piasters FROM approval_requests WHERE id = ?', rid).unit_price_piasters, 360000);
  } finally { await app.close(); }
});

test('بوابة مقدم الخدمة: المستشفى بتشوف أطباءها، والطبيب بيشوف حالاته بس', async () => {
  const app = await boot();
  try {
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const ortho = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'Dr. Ahmed%'");
    const internal = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'Dr. Mona%'");

    const hospitalClient = new Client(app.base);
    await hospitalClient.login('hospital@demo.local', PROVIDER_PASSWORD);
    // مفيش موافقات افتراضيًا: لازم بحث برقم الكارنية
    const emptyList = await hospitalClient.get('/portal/requests?tab=all');
    assert.equal(emptyList.status, 200);
    const anyReq = q.get(app.db, 'SELECT request_no FROM approval_requests WHERE provider_id = ? LIMIT 1', hospital.id);
    assert.ok(!emptyList.text.includes(anyReq.request_no), 'no requests before a card number search');

    const hospitalReq = q.get(app.db, `SELECT ar.request_no, u.employee_no FROM approval_requests ar JOIN users u ON u.id = ar.member_id WHERE ar.provider_id = ? LIMIT 1`, hospital.id);
    const list = await hospitalClient.get('/portal/requests?tab=all&q=' + encodeURIComponent(hospitalReq.employee_no));
    assert.equal(list.status, 200);
    assert.ok(list.text.includes(hospitalReq.request_no), 'the searched member request shows');

    // طلبات الطبيبين التابعين تظهر للمستشفى لو بحثت برقم كارنية مشتركهم
    const orthoReq = q.get(app.db, `SELECT ar.request_no, u.employee_no FROM approval_requests ar JOIN users u ON u.id = ar.member_id WHERE ar.provider_id = ? LIMIT 1`, ortho.id);
    const orthoListForHospital = await hospitalClient.get('/portal/requests?tab=all&q=' + encodeURIComponent(orthoReq.employee_no));
    assert.ok(orthoListForHospital.text.includes(orthoReq.request_no), 'affiliated doctor requests are visible to the hospital');

    const orthoClient = new Client(app.base);
    await orthoClient.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const orthoList = await orthoClient.get('/portal/requests?tab=all&q=' + encodeURIComponent(orthoReq.employee_no));
    assert.ok(orthoList.text.includes(orthoReq.request_no));
    const hospitalListForOrtho = await orthoClient.get('/portal/requests?tab=all&q=' + encodeURIComponent(hospitalReq.employee_no));
    assert.ok(!hospitalListForOrtho.text.includes(hospitalReq.request_no), 'a doctor does not see the hospital request');
    // الطبيب مش بيشوف طلب مستشفى تاني حتى باللينك المباشر
    const hospitalRequestRow = q.get(app.db, 'SELECT id FROM approval_requests WHERE provider_id = ? LIMIT 1', hospital.id);
    const peek = await orthoClient.get(`/portal/requests/${hospitalRequestRow.id}`);
    assert.equal(peek.status, 404);

    // المستشفى بتشوف مطالباتها ومطالبات أطبائها
    const claimsPage = await hospitalClient.get('/portal/claims?tab=all');
    assert.equal(claimsPage.status, 200);
    // بوابة مقدم الخدمة بتعرض مطالباته اللي في باتش مجمع بس
    const batched = q.get(app.db, `SELECT c.claim_no FROM claims c JOIN claim_batches cb ON cb.id = c.batch_id
                                   WHERE c.provider_id = ? AND cb.period_year IS NULL LIMIT 1`, hospital.id);
    const loose = q.get(app.db, `SELECT c.claim_no FROM claims c WHERE c.provider_id = ? AND c.batch_id IS NULL LIMIT 1`, hospital.id);
    if (batched) assert.ok(claimsPage.text.includes(batched.claim_no), 'المطالبة المجمعة ظاهرة');
    if (loose) assert.ok(!claimsPage.text.includes(loose.claim_no), 'المطالبة اللي مش في باتش مش ظاهرة');
  } finally { await app.close(); }
});

test('دورة كاملة: طلب من المشترك -> موافقة -> مطالبة -> تسعير -> سداد جزئي ثم كامل', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const form = await member.get('/member/requests/new');
    assert.equal(form.status, 200);

    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");
    const created = await newRequest(member, { serviceId: consult.id, providerId: clinic.id, amount: '450.00' });
    assert.equal(created.status, 303);
    assert.match(created.location, /^\/member\/requests\/\d+$/);
    const requestId = Number(created.location.split('/').pop());

    const row = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', requestId);
    assert.equal(row.status, 'pending');
    assert.match(row.request_no, /^REQ-\d{4}-\d{4}$/);
    // 450 على سعر تعاقد 400 وتحمل 20% بسقف 100 => 80
    assert.equal(row.patient_share_estimate_piasters, 8000);

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const inbox = q.get(app.db, "SELECT COUNT(*) AS c FROM notifications WHERE title = 'New approval request'");
    assert.ok(inbox.c >= 2);
    const pendingList = await approvals.get('/approvals?tab=pending');
    assert.ok(pendingList.text.includes(row.request_no));

    // رفض بدون سبب مرفوض
    const noReason = await approvals.post(`/approvals/${requestId}/decide`, { action: 'reject', reason: '' });
    assert.equal(noReason.status, 400);
    assert.equal(q.get(app.db, 'SELECT status FROM approval_requests WHERE id = ?', requestId).status, 'pending');

    const approved = await approvals.post(`/approvals/${requestId}/decide`, { action: 'approve', reason: 'مستوفي للائحة.' });
    assert.equal(approved.status, 303);
    const after = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', requestId);
    assert.equal(after.status, 'approved');
    assert.ok(after.decided_by);
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', requestId);
    assert.ok(claim, 'المطالبة اتولدت');
    assert.equal(claim.status, 'received');
    assert.match(claim.claim_no, /^CLM-\d{4}-\d{4}$/);
    assert.ok(q.get(app.db, "SELECT COUNT(*) AS c FROM notifications WHERE user_id = (SELECT id FROM users WHERE role='member') AND title LIKE 'Your request %was approved'").c >= 1);

    // مينفعش نقرر تاني
    const twice = await approvals.post(`/approvals/${requestId}/decide`, { action: 'reject', reason: 'بعد كده' });
    assert.equal(twice.status, 409);

    const claims = new Client(app.base);
    await claims.login('claims@demo.local');
    const detail = await claims.get(`/claims/${claim.id}`);
    assert.equal(detail.status, 200);

    const calc = await claims.post(`/claims/${claim.id}/calculate`, { invoice_no: 'INV-TEST-1', invoice_amount: '500' });
    assert.equal(calc.status, 303);
    const c2 = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', claim.id);
    // فاتورة 500 على سعر تعاقد 400: محتسب 400، خصم 100.
    // التحمّل من برنامج المشترك: العيادات الخارجية 20% = 80.00.
    // المصاريف الإدارية 5% على الصافي بعد التحمّل (320) = 16.00، والصافي للمقدم 304.00.
    assert.equal(c2.status, 'calculated');
    assert.equal(c2.billable_piasters, 40000);
    assert.equal(c2.discount_piasters, 10000);
    assert.equal(c2.admin_fee_piasters, 1600);
    assert.equal(c2.patient_share_piasters, 8000);
    assert.equal(c2.net_payable_piasters, 30400);

    // سداد جزئي أكبر من المتبقي مرفوض
    const tooMuch = await claims.post(`/claims/${claim.id}/pay`, { mode: 'partial', amount: '900', method: 'bank_transfer' });
    assert.equal(tooMuch.status, 400);

    const part = await claims.post(`/claims/${claim.id}/pay`, { mode: 'partial', amount: '100', method: 'bank_transfer', reference: 'TRF-1' });
    assert.equal(part.status, 303);
    const c3 = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', claim.id);
    assert.equal(c3.status, 'partially_paid');
    assert.equal(c3.paid_piasters, 10000);

    const rest = await claims.post(`/claims/${claim.id}/pay`, { mode: 'full', method: 'cheque' });
    assert.equal(rest.status, 303);
    const c4 = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', claim.id);
    assert.equal(c4.status, 'paid');
    assert.equal(c4.paid_piasters, 30400);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM payments WHERE claim_id = ?', claim.id).c, 2);
  } finally { await app.close(); }
});

test('طلب مستندات ثم رفض بسبب', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const lab = q.get(app.db, "SELECT * FROM providers WHERE type = 'lab'");
    const created = await newRequest(member, { serviceId: service.id, providerId: lab.id, amount: '150' });
    const rid = Number(created.location.split('/').pop());

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const docs = await approvals.post(`/approvals/${rid}/decide`, { action: 'request_documents', reason: 'محتاجين تقرير الطبيب.' });
    assert.equal(docs.status, 303);
    assert.equal(q.get(app.db, 'SELECT status FROM approval_requests WHERE id = ?', rid).status, 'documents_requested');
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM claims WHERE approval_request_id = ?', rid).c, 0);

    const rejected = await approvals.post(`/approvals/${rid}/decide`, { action: 'reject', reason: 'المستندات مش كافية.' });
    assert.equal(rejected.status, 303);
    assert.equal(q.get(app.db, 'SELECT status FROM approval_requests WHERE id = ?', rid).status, 'rejected');
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM claims WHERE approval_request_id = ?', rid).c, 0);
  } finally { await app.close(); }
});

test('حماية: CSRF ناقص يترفض، ومشترك ما يقدرش يفتح طلب مشترك تاني', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');

    const noToken = await member.raw('/member/requests', {
      method: 'POST',
      form: { service_id: '1', provider_id: '1', medical_recommendation: 'بدون توكن', estimated_amount: '100' },
    });
    assert.equal(noToken.status, 403);

    // المسؤول ينشئ مشترك تاني
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const made = await admin.post('/admin/users', {
      full_name: 'مشترك تاني', email: 'second.member@demo.local', role: 'member', password: 'Another@12345', employee_no: 'EMP-2002',
      program_id: String(q.get(app.db, 'SELECT id FROM policy_programs ORDER BY id LIMIT 1').id),
    });
    assert.equal(made.status, 303);

    const other = new Client(app.base);
    const login = await other.login('second.member@demo.local', 'Another@12345');
    assert.equal(login.status, 302);

    const existing = q.get(app.db, 'SELECT id FROM approval_requests LIMIT 1');
    const peek = await other.get(`/member/requests/${existing.id}`);
    assert.equal(peek.status, 404);
  } finally { await app.close(); }
});

test('الإشعارات: تظهر للمستخدم وتتقري', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const before = q.get(app.db, "SELECT COUNT(*) AS c FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.role = 'member' AND n.read_at IS NULL").c;
    assert.ok(before > 0);
    const list = await member.get('/notifications');
    assert.equal(list.status, 200);
    const mark = await member.post('/notifications/read-all', {});
    assert.equal(mark.status, 303);
    const after = q.get(app.db, "SELECT COUNT(*) AS c FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.role = 'member' AND n.read_at IS NULL").c;
    assert.equal(after, 0);
  } finally { await app.close(); }
});

test('المساعد: بيعمل طلب موافقة حقيقي ويقول القواعد والمستندات', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const page = await member.get('/assistant');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Your assistant'));

    const before = q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c;
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");
    const made = await member.post('/assistant/actions/request', {
      service_id: String(service.id),
      provider_id: String(clinic.id),
      amount: '450',
      recommendation: 'ألم في الركبة من أسبوع ومحتاج استشارة عظام.',
    });
    assert.equal(made.status, 303);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c, before + 1);

    const created = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(created.status, 'pending');
    assert.equal(created.unit_price_piasters, 40000);
    assert.equal(created.patient_share_estimate_piasters, 8000);

    const thread = q.get(app.db, "SELECT * FROM assistant_threads WHERE owner_user_id = (SELECT id FROM users WHERE email='member@demo.local') AND kind='self'");
    const lastMsg = q.get(app.db, 'SELECT * FROM assistant_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1', thread.id);
    assert.ok(lastMsg.body.includes('Required documents'));
    assert.ok(lastMsg.body.includes(created.request_no));

    const asked = await member.post('/assistant/message', { thread_id: String(thread.id), body: 'rules for RAD-MRI and the required documents' });
    assert.equal(asked.status, 303);
    const rulesMsg = q.get(app.db, 'SELECT * FROM assistant_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1', thread.id);
    assert.ok(rulesMsg.body.includes('Imaging') || rulesMsg.body.includes('Imaging'));
  } finally { await app.close(); }
});

test('المساعد: حجز موعد حقيقي وإرسال نتائج لمساعد الطبيب', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    await member.get('/assistant');

    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const booked = await member.post('/assistant/actions/appointment', {
      provider_id: String(hospital.id), date: '2027-01-05', time: '10:30', note: 'صباحًا',
    });
    assert.equal(booked.status, 303);
    const appt = q.get(app.db, 'SELECT * FROM appointments ORDER BY id DESC LIMIT 1');
    assert.equal(appt.status, 'booked');
    assert.equal(appt.scheduled_at, '2027-01-05 10:30');
    assert.equal(Number(appt.provider_id), Number(hospital.id));

    const hospitalClient = new Client(app.base);
    await hospitalClient.login('hospital@demo.local', PROVIDER_PASSWORD);
    const portal = await hospitalClient.get('/portal');
    assert.ok(portal.text.includes('2027-01-05'));

    const providerUser = q.get(app.db, "SELECT id FROM users WHERE email = 'hospital@demo.local'");
    const reqRow = q.get(app.db, 'SELECT id FROM approval_requests WHERE provider_id = ? LIMIT 1', hospital.id);
    const sent = await member.post('/assistant/actions/send', {
      peer_user_id: String(providerUser.id),
      entity_id: String(reqRow.id),
      body: 'ابعت نتائج التحاليل للدكتور وخلّيه يرد عليّا',
    });
    assert.equal(sent.status, 303);

    const memberThreads = q.all(app.db, "SELECT t.* FROM assistant_threads t JOIN users u ON u.id = t.owner_user_id WHERE u.email = 'member@demo.local' AND t.kind = 'peer'");
    assert.equal(memberThreads.length, 1);
    const providerThreads = q.all(app.db, "SELECT t.* FROM assistant_threads t JOIN users u ON u.id = t.owner_user_id WHERE u.email = 'hospital@demo.local' AND t.kind = 'peer'");
    assert.equal(providerThreads.length, 1);
    const mirrored = q.all(app.db, 'SELECT * FROM assistant_messages WHERE thread_id = ?', providerThreads[0].id);
    assert.ok(mirrored.some((m) => m.author === 'peer' && m.body.includes('results')));
    assert.ok(mirrored.some((m) => m.author === 'assistant'));

    const provClient = new Client(app.base);
    await provClient.login('hospital@demo.local', PROVIDER_PASSWORD);
    const provAssistant = await provClient.get('/assistant');
    assert.equal(provAssistant.status, 200);
    const replied = await provClient.post('/assistant/message', { thread_id: String(providerThreads[0].id), body: 'تم استلام النتائج وهنراجعها' });
    assert.equal(replied.status, 303);
  } finally { await app.close(); }
});

test('صلاحيات المساعد: مقدم الخدمة مش بيعمل طلبات موافقة', async () => {
  const app = await boot();
  try {
    const provider = new Client(app.base);
    await provider.login('hospital@demo.local', PROVIDER_PASSWORD);
    await provider.get('/assistant');
    const service = q.get(app.db, 'SELECT * FROM services LIMIT 1');
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const res = await provider.post('/assistant/actions/request', {
      service_id: String(service.id), provider_id: String(hospital.id), amount: '100', recommendation: 'محاولة غير مسموحة',
    });
    assert.equal(res.status, 403);
  } finally { await app.close(); }
});

test('الوثائق: طلب مستند من الموافقات ورفعه من المشترك وقبوله', async () => {
  const app = await boot();
  try {
    const reqRow = q.get(app.db, "SELECT ar.* FROM approval_requests ar WHERE ar.status = 'pending' LIMIT 1");
    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await approvals.get('/documents');
    const requested = await approvals.post('/documents', {
      entity_type: 'request', entity_id: String(reqRow.id), doc_type: 'medical_report',
      title: 'Treating doctor\'s report', as_request: '1', back: '/documents',
    });
    assert.equal(requested.status, 303);
    const doc = q.get(app.db, "SELECT * FROM documents WHERE title = 'Treating doctor''s report' ORDER BY id DESC LIMIT 1");
    assert.equal(doc.status, 'requested');

    const member = new Client(app.base);
    await member.login('member@demo.local');
    await member.get('/documents');
    const uploaded = await member.post('/documents', {
      entity_type: 'request', entity_id: String(reqRow.id), doc_type: 'medical_report',
      title: 'Treating doctor\'s report', reference: 'DOC-TEST-1', back: '/documents',
    });
    assert.equal(uploaded.status, 303);
    const uploadedDoc = q.get(app.db, "SELECT * FROM documents WHERE reference = 'DOC-TEST-1'");
    assert.equal(uploadedDoc.status, 'received');

    const accepted = await approvals.post('/documents/' + uploadedDoc.id + '/status', { status: 'accepted', back: '/documents' });
    assert.equal(accepted.status, 303);
    assert.equal(q.get(app.db, 'SELECT status FROM documents WHERE id = ?', uploadedDoc.id).status, 'accepted');
  } finally { await app.close(); }
});

test('الدفع: دفعة مجمعة بتسدد مطالبات مقدم خدمة مرة واحدة', async () => {
  const app = await boot();
  try {
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");
    const openClaims = q.all(app.db, "SELECT * FROM claims WHERE provider_id = ? AND status IN ('calculated','partially_paid') AND net_payable_piasters > paid_piasters AND invoice_no IS NOT NULL AND batch_id IS NULL", clinic.id);
    assert.ok(openClaims.length >= 1);
    openClaims.forEach((c) => confirmService(app.db, c.approval_request_id));

    const claims = new Client(app.base);
    await claims.login('claims@demo.local');
    await claims.get('/payments?provider=' + clinic.id);
    const ids = openClaims.map((c) => String(c.id));
    const res = await claims.post('/payments/batch', {
      provider_id: String(clinic.id), method: 'bank_transfer', reference: 'TRF-BATCH-TEST', claim_ids: ids,
    });
    assert.equal(res.status, 303);
    const batch = q.get(app.db, 'SELECT * FROM payment_batches ORDER BY id DESC LIMIT 1');
    assert.match(batch.batch_no, /^PAY-\d{4}-\d{4}$/);
    assert.equal(batch.claims_count, ids.length);
    for (const c of openClaims) {
      const after = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', c.id);
      assert.equal(after.status, 'paid');
      assert.equal(after.paid_piasters, after.net_payable_piasters);
    }

    const provider = new Client(app.base);
    await provider.login('hospital@demo.local', PROVIDER_PASSWORD);
    const hospitalBatch = q.get(app.db, "SELECT b.* FROM payment_batches b JOIN providers p ON p.id = b.provider_id WHERE p.type = 'hospital' ORDER BY b.id DESC LIMIT 1");
    const page = await provider.get('/portal/payments');
    assert.ok(page.text.includes(hospitalBatch.batch_no));
  } finally { await app.close(); }
});

test('مقدم الخدمة: بيعمل طلب موافقة حقيقي بيظهر في الموافقات وفي حساب المشترك', async () => {
  const app = await boot();
  try {
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'");

    const provider = new Client(app.base);
    await provider.login('hospital@demo.local', PROVIDER_PASSWORD);
    const form = await provider.get('/portal/requests/new');
    assert.equal(form.status, 200);
    assert.ok(form.text.includes('Request rules'));

    // حد المرات بقى منع: ندي استثناء معتمد عشان الطلب يمشي
    q.run(app.db, `INSERT INTO policy_exceptions (policy_id, member_id, service_id, amount_piasters, status, reason, created_at)
      VALUES (?,?,?,?, 'approved', 'استثناء تجريبي للرنين', ?)`, member.policy_id, member.id, service.id, 400000, new Date().toISOString());
    const before = q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c;
    const made = await provider.post('/portal/requests', {
      member_id: String(member.id),
      service_id: String(service.id),
      amount: '3700',
      diagnosis_code: 'I10',
      diagnosis: 'صداع شديد مع زغللة — الطبيب طالب رنين على المخ بالصبغة.',
      notes: 'الحالة مستعجلة',
    });
    assert.equal(made.status, 303);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c, before + 1);

    const created = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(created.status, 'pending');
    assert.equal(created.source, 'provider');
    assert.equal(created.unit_price_piasters, 360000); // سعر المستشفى مش سعر التعاقد
    assert.equal(created.patient_share_estimate_piasters, 50000); // 20% بسقف 500
    assert.ok(created.medical_recommendation.includes('Provider note'));

    // بيظهر في طابور الموافقات
    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const inbox = await approvals.get('/approvals?tab=pending');
    assert.ok(inbox.text.includes(created.request_no));
    const detail = await approvals.get('/approvals/' + created.id);
    assert.ok(detail.text.includes('Submitted by'));

    // وبيظهر في حساب المشترك
    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    const myRequests = await memberClient.get('/member');
    assert.ok(myRequests.text.includes(created.request_no));
    const memberDetail = await memberClient.get('/member/requests/' + created.id);
    assert.equal(memberDetail.status, 200);
  } finally { await app.close(); }
});

test('مقدم الخدمة: خدمة مش محتاجة موافقة مسبقة بتتوافق تلقائيًا وبتولّد مطالبة', async () => {
  const app = await boot();
  try {
    const lab = q.get(app.db, "SELECT * FROM providers WHERE type = 'lab'");
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    assert.equal(service.requires_preapproval, 0);

    // حساب دخول للمعمل عشان نقدر نجرّب
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const acc = await admin.post('/admin/providers/' + lab.id + '/account', {
      full_name: 'إدارة معمل النور', email: 'lab@demo.local', password: 'Lab@20260',
    });
    assert.equal(acc.status, 303);

    const labClient = new Client(app.base);
    const login = await labClient.login('lab@demo.local', 'Lab@20260');
    assert.equal(login.status, 302);

    const made = await labClient.post('/portal/requests', {
      member_id: String(member.id),
      service_id: String(service.id),
      amount: '160',
      diagnosis_code: 'I10',
      diagnosis: 'متابعة صورة دم كاملة بناءً على طلب الطبيب.',
    });
    assert.equal(made.status, 303);

    const created = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(created.status, 'approved');
    assert.equal(created.source, 'provider');
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', created.id);
    assert.ok(claim, 'المطالبة اتولدت تلقائيًا');
    assert.equal(claim.status, 'received');
    assert.equal(claim.unit_price_piasters, 14000);
  } finally { await app.close(); }
});

test('مقدم الخدمة: الطبيب بيعمل طلبات لمشتركيه بس', async () => {
  const app = await boot();
  try {
    const doctor = q.get(app.db, "SELECT * FROM providers WHERE type = 'doctor' AND name LIKE 'Dr. Ahmed%'");
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");

    const doctorClient = new Client(app.base);
    await doctorClient.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const form = await doctorClient.get('/portal/requests/new');
    assert.equal(form.status, 200);
    assert.ok(form.text.includes('their own members'));

    // مشترك مرتبط بيه (ليه طلب عنده) — مسموح
    const ok = await doctorClient.post('/portal/requests', {
      member_id: String(member.id), service_id: String(service.id), amount: '450',
      diagnosis_code: 'I10',
      diagnosis: 'متابعة ألم الكتف بعد العلاج الطبيعي.',
    });
    assert.equal(ok.status, 303);

    // مشترك جديد مش مرتبط بيه — مرفوض
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    await admin.post('/admin/users', {
      full_name: 'مشترك جديد', email: 'new.member@demo.local', role: 'member', password: 'NewMember@123', employee_no: 'EMP-9001',
      program_id: String(q.get(app.db, 'SELECT id FROM policy_programs ORDER BY id LIMIT 1').id),
    });
    const newMember = q.get(app.db, "SELECT * FROM users WHERE email = 'new.member@demo.local'");
    const refused = await doctorClient.post('/portal/requests', {
      member_id: String(newMember.id), service_id: String(service.id), amount: '450',
      diagnosis_code: 'I10',
      diagnosis: 'محاولة لمشترك مش من مشتركي الطبيب.',
    });
    assert.equal(refused.status, 400);
  } finally { await app.close(); }
});

test('مقدم الخدمة: تجاوز الحد السنوي بيمنع إنشاء الطلب (منع مش تحذير)', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");
    // نستهلك الحد المسموح (12 استشارة في السنة)
    for (let i = 0; i < service.annual_limit_count; i += 1) {
      q.run(app.db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
         unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?, 'approved', ?, 'provider', ?, ?)`,
      'SEED-LIMIT-' + i, member.id, service.id, clinic.id, 'استهلاك سابق', 40000, 40000, 8000, member.id,
      new Date().toISOString().slice(0, 19) + 'Z', new Date().toISOString().slice(0, 19) + 'Z');
    }

    const clinicAccount = new Client(app.base);
    await clinicAccount.login('admin@demo.local');
    await clinicAccount.post('/admin/providers/' + clinic.id + '/account', {
      full_name: 'إدارة عيادات الشفاء', email: 'clinic@demo.local', password: 'Clinic@2026',
    });
    const clinicClient = new Client(app.base);
    await clinicClient.login('clinic@demo.local', 'Clinic@2026');

    const before = q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c;
    const made = await clinicClient.post('/portal/requests', {
      member_id: String(member.id), service_id: String(service.id), amount: '420',
      diagnosis_code: 'I10',
      diagnosis: 'استشارة إضافية بعد استهلاك الحد السنوي.',
    });
    assert.equal(made.status, 400);
    assert.ok(made.text.toLowerCase().includes('limit'), 'رسالة الحد بتظهر للمقدم');
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c, before, 'مفيش طلب اتخلق');

    q.run(app.db, `INSERT INTO policy_exceptions (policy_id, member_id, service_id, amount_piasters, status, reason, created_at)
      VALUES (?,?,?,?, 'approved', 'استثناء تجريبي', ?)`, member.policy_id, member.id, service.id, 50000, new Date().toISOString());
    const allowed = await clinicClient.post('/portal/requests', {
      member_id: String(member.id), service_id: String(service.id), amount: '420',
      diagnosis_code: 'I10',
      diagnosis: 'استشارة إضافية باستثناء معتمد.',
    });
    assert.equal(allowed.status, 303, 'الاستثناء المعتمد بيسمح بالطلب');
  } finally { await app.close(); }
});


// ===== الموافقات المسبقة =====
const isoDay = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

const issueAuth = (client, {
  memberId, serviceIds, providerId = '', kind = 'standard',
  from = isoDay(-1), to = isoDay(60), quantity = '4', monthly = '1', cap = '2000',
  reason = 'موافقة تجريبية: حالة محتاجة متابعة.', diagnosisCode = 'I10',
}) => client.post('/preauth', {
  diagnosis_code: diagnosisCode,
  member_id: String(memberId),
  service_ids: serviceIds.map(String),
  provider_id: providerId ? String(providerId) : '',
  kind,
  valid_from: from,
  valid_to: to,
  quantity_limit: quantity,
  monthly_count: monthly,
  amount_cap: cap,
  reason,
  notes: '',
});

test('موافقة مسبقة: بتتصدر من الموافقات وبتظهر للمشترك ومقدم الخدمة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');

    // القائمة بيفتح
    const list = await approvals.get('/preauth');
    assert.equal(list.status, 200);
    assert.ok(list.text.includes('Pre-Approvals'));

    // إصدار
    const made = await issueAuth(approvals, { memberId: member.id, serviceIds: [service.id], providerId: clinic.id });
    assert.equal(made.status, 303);
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');
    assert.match(auth.auth_no, /^PA-\d{4}-\d{4}$/);
    assert.equal(auth.status, 'active');
    assert.equal(Number(auth.quantity_limit), 4);
    assert.equal(Number(auth.amount_cap_piasters), 200000);
    assert.equal(Number(auth.created_by), q.get(app.db, "SELECT id FROM users WHERE email = 'approvals@demo.local'").id);
    const linked = q.all(app.db, 'SELECT * FROM pre_authorization_services WHERE auth_id = ?', auth.id);
    assert.equal(linked.length, 1);

    // المشترك بيشوفها
    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    const memberList = await memberClient.get('/preauth');
    assert.equal(memberList.status, 200);
    assert.ok(memberList.text.includes(auth.auth_no));
    const detail = await memberClient.get('/preauth/' + auth.id);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes(service.name));

    // مقدم الخدمة بيشوفها
    const clinicAccount = new Client(app.base);
    await clinicAccount.login('admin@demo.local');
    await clinicAccount.post('/admin/providers/' + clinic.id + '/account', {
      full_name: 'إدارة عيادات الشفاء', email: 'clinic2@demo.local', password: 'Clinic@2026',
    });
    const clinicClient = new Client(app.base);
    await clinicClient.login('clinic2@demo.local', 'Clinic@2026');
    const portalList = await clinicClient.get('/preauth');
    assert.equal(portalList.status, 200);
    assert.ok(portalList.text.includes(auth.auth_no));

    // المشترك ما يقدرش يصدر
    const refused = await issueAuth(memberClient, { memberId: member.id, serviceIds: [service.id] });
    assert.equal(refused.status, 403);
  } finally { await app.close(); }
});

test('موافقة مسبقة: الطلب المتغطي بيتوافق فورًا وبيتخصم من الكمية والسقف', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");
    const before = q.get(app.db, 'SELECT COUNT(*) AS n FROM approval_requests').n;

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const made = await issueAuth(approvals, {
      memberId: member.id, serviceIds: [service.id], providerId: clinic.id, quantity: '3', cap: '1000',
    });
    assert.equal(made.status, 303);
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');

    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    const created = await newRequest(memberClient, { serviceId: service.id, providerId: clinic.id, amount: 420 });
    assert.equal(created.status, 303);

    const req = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS n FROM approval_requests').n, before + 1);
    assert.equal(req.status, 'approved');
    assert.equal(Number(req.pre_auth_id), auth.id);
    assert.match(req.decision_reason, /pre-approval/i);

    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', req.id);
    assert.ok(claim, 'لازم تتولّد مطالبة');
    assert.equal(claim.status, 'received');

    const after = q.get(app.db, 'SELECT * FROM pre_authorizations WHERE id = ?', auth.id);
    assert.equal(Number(after.quantity_used), 1);
    assert.ok(Number(after.amount_used_piasters) > 0, 'السقف المستهلك لازم يزيد');

    // الاستهلاك بيظهر في صفحة الموافقة
    const detail = await memberClient.get('/preauth/' + auth.id);
    assert.ok(detail.text.includes(req.request_no));
  } finally { await app.close(); }
});

test('موافقة مسبقة: الطلب اللي بره السقف المالي بيرجع للمراجعة العادية', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await issueAuth(approvals, {
      memberId: member.id, serviceIds: [service.id], providerId: clinic.id, quantity: '3', cap: '100',
    });
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');

    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    await newRequest(memberClient, { serviceId: service.id, providerId: clinic.id, amount: 420 });
    const req = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(req.status, 'pending');
    assert.equal(req.pre_auth_id, null);
    const after = q.get(app.db, 'SELECT * FROM pre_authorizations WHERE id = ?', auth.id);
    assert.equal(Number(after.quantity_used), 0);
  } finally { await app.close(); }
});

test('موافقة مزمنة: الكمية = عدد الشهور × عدد الصرف في الشهر', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const drug = q.get(app.db, "SELECT * FROM services WHERE code = 'DRUG-30'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const made = await issueAuth(approvals, {
      memberId: member.id, serviceIds: [drug.id], providerId: clinic.id, kind: 'chronic',
      from: isoDay(0), to: isoDay(182), monthly: '1', cap: '6000',
      reason: 'علاج مزمن: صرف شهري لمدة 6 شهور.',
    });
    assert.equal(made.status, 303);
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');
    assert.equal(auth.kind, 'chronic');
    assert.equal(Number(auth.monthly_count), 1);
    assert.ok(Number(auth.quantity_limit) >= 6, 'الكمية لازم تكون 6 على الأقل');
    assert.ok(Number(auth.quantity_limit) <= 7, 'الكمية لازم تكون حوالي 6');
  } finally { await app.close(); }
});

test('موافقة مسبقة: الإلغاء بيوقف الاستخدام وبيتسجل مين لغاها وليه', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await issueAuth(approvals, { memberId: member.id, serviceIds: [service.id], providerId: clinic.id });
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');

    const canceled = await approvals.post('/preauth/' + auth.id + '/cancel', {
      cancel_reason: 'تغيّرت الخطة العلاجية للمشترك.',
    });
    assert.equal(canceled.status, 303);
    const after = q.get(app.db, 'SELECT * FROM pre_authorizations WHERE id = ?', auth.id);
    assert.equal(after.status, 'canceled');
    assert.ok(after.canceled_at);
    assert.equal(after.cancel_reason, 'تغيّرت الخطة العلاجية للمشترك.');
    assert.equal(Number(after.canceled_by), q.get(app.db, "SELECT id FROM users WHERE email = 'approvals@demo.local'").id);

    // طلب بعد الإلغاء مش بيتغطى
    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    await newRequest(memberClient, { serviceId: service.id, providerId: clinic.id, amount: 150 });
    const req = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(req.status, 'pending');
  } finally { await app.close(); }
});

test('موافقة مسبقة: تعديل المدة والعدد بيتسجل في سجل الموافقة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'PHYSIO-06'");

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await issueAuth(approvals, {
      memberId: member.id, serviceIds: [service.id], quantity: '6', cap: '',
      reason: 'جلسات علاج طبيعي بعد إصابة.',
    });
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');
    const updated = await approvals.post('/preauth/' + auth.id + '/update', {
      valid_to: isoDay(90), quantity_limit: '8', amount_cap: '1500',
      reason: 'جلسات علاج طبيعي بعد إصابة — زيادة الجلسات.', notes: 'بقرار الطبيب المعالج.',
    });
    assert.equal(updated.status, 303);
    const after = q.get(app.db, 'SELECT * FROM pre_authorizations WHERE id = ?', auth.id);
    assert.equal(Number(after.quantity_limit), 8);
    assert.equal(Number(after.amount_cap_piasters), 150000);
    assert.ok(after.reason.includes('زيادة الجلسات'));
  } finally { await app.close(); }
});


// ===== منظومة الكشف الإلكتروني =====
const dayIso = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
// آخر يوم في الشهر اللي بعده: مدة = شهرين تقويميين بالظبط، مهما كان تاريخ اليوم
const endOfNextMonth = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).toISOString().slice(0, 10); };

const openVisit = (client, { memberId, serviceIds, date = dayIso(0), complaint = 'ألم ومتابعة', diagnosis = 'تشخيص مبدئي', plan = 'خطة علاج', specialtyId = '1', diagnosisCode = 'M54.5' }) =>
  client.post('/visits', {
    member_id: String(memberId), visit_date: date, complaint, diagnosis, plan, diagnosis_code: diagnosisCode,
    specialty_id: String(specialtyId),
    service_ids: serviceIds.map(String),
  });

test('الكشف الإلكتروني: كشف بكود واحد وخدمات بأكواد مترابطة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const services = q.all(app.db, "SELECT * FROM services WHERE code IN ('LAB-CBC','RAD-MRI') ORDER BY id");

    const hosp = new Client(app.base);
    await hosp.login('hospital@demo.local', PROVIDER_PASSWORD);
    const form = await hosp.get('/visits/new');
    assert.equal(form.status, 200);
    assert.ok(form.text.includes('mic-btn'), 'زرار المايك لازم يكون في الفورم');

    const made = await openVisit(hosp, { memberId: member.id, serviceIds: services.map((s) => s.id) });
    assert.equal(made.status, 303);

    const visit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.match(visit.visit_no, /^VIS-\d{4}-\d{4}$/);
    assert.equal(Number(visit.provider_id), Number(hospital.id));

    const rows = q.all(app.db, 'SELECT * FROM approval_requests WHERE visit_id = ? ORDER BY id', visit.id);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.match(row.service_code, /^SVC-\d{4}-\d{4}$/);
      assert.equal(Number(row.member_id), Number(member.id));
    }

    const detail = await hosp.get('/visits/' + visit.id);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes(visit.visit_no));
    for (const row of rows) assert.ok(detail.text.includes(row.service_code));

    // أكواد الخدمة والكشف بيرحّلوا للصفحة الصح حسب الحساب
    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    const memberVisit = await memberClient.get('/visits');
    assert.equal(memberVisit.status, 200);
    assert.ok(memberVisit.text.includes(visit.visit_no));
    const memberService = await memberClient.get('/s/' + rows[0].service_code);
    assert.equal(memberService.status, 303);
    assert.equal(memberService.location, `/member/requests/${rows[0].id}`);
    const memberVisitLink = await memberClient.get('/v/' + visit.visit_no);
    assert.equal(memberVisitLink.location, `/visits/${visit.id}`);

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const staffService = await approvals.get('/s/' + rows[0].service_code);
    assert.equal(staffService.location, `/approvals/${rows[0].id}`);
    const approvalPage = await approvals.get('/approvals/' + rows[0].id);
    assert.ok(approvalPage.text.includes(rows[0].service_code));
    assert.ok(approvalPage.text.includes(visit.visit_no));
  } finally { await app.close(); }
});

test('الكشف الإلكتروني: الخدمة المتغطية بموافقة مسبقة بتتوافق فورًا وبتتولّد مطالبة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'PHYSIO-06'");

    // موافقة مسبقة سارية على الخدمة عند المستشفى
    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await approvals.post('/preauth', {
      member_id: String(member.id), service_ids: [String(service.id)], provider_id: String(hospital.id),
      kind: 'standard', valid_from: dayIso(-1), valid_to: dayIso(60),
      quantity_limit: '3', amount_cap: '5000', reason: 'موافقة على جلسات العلاج الطبيعي.', notes: '', diagnosis_code: 'I10',
    });

    const hosp = new Client(app.base);
    await hosp.login('hospital@demo.local', PROVIDER_PASSWORD);
    const made = await openVisit(hosp, { memberId: member.id, serviceIds: [service.id] });
    assert.equal(made.status, 303);

    const row = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(row.status, 'approved');
    assert.ok(row.pre_auth_id, 'الطلب لازم يتغطى بالموافقة المسبقة');
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', row.id);
    assert.ok(claim, 'لازم تتولّد مطالبة');
  } finally { await app.close(); }
});

test('الكشف الإلكتروني: الطبيب بيفتح كشوف لمشتركيه بس، والإقفال بيمنع الإضافة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const doctor = q.get(app.db, "SELECT * FROM providers WHERE type = 'doctor' AND name LIKE '%Ahmed%' LIMIT 1");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");

    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const okVisit = await openVisit(doc, { memberId: member.id, serviceIds: [service.id] });
    assert.equal(okVisit.status, 303);

    // المشترك لازم يتبع وثيقة وبرنامج علاجي: من غير برنامج الحساب مايتعملش
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    await admin.get('/admin/users');
    const noProgram = await admin.post('/admin/users', {
      full_name: 'مشترك من غير برنامج', email: 'no.program@demo.local', role: 'member', password: 'OtherMember@123', employee_no: 'EMP-7777',
    });
    assert.equal(noProgram.status, 400, 'مشترك من غير برنامج علاجي مايتعملش');
    const withProgram = await admin.post('/admin/users', {
      full_name: 'مشترك تاني', email: 'other.member@demo.local', role: 'member', password: 'OtherMember@123', employee_no: 'EMP-7778',
      program_id: String(q.get(app.db, 'SELECT id FROM policy_programs ORDER BY id LIMIT 1').id),
    });
    assert.equal(withProgram.status, 303, 'بالبرنامج الحساب بيتعمل');
    const other = q.get(app.db, "SELECT * FROM users WHERE email = 'other.member@demo.local'");
    assert.equal(Number(other.policy_id), Number(q.get(app.db, 'SELECT policy_id FROM policy_programs ORDER BY id LIMIT 1').policy_id), 'الوثيقة جاية من البرنامج');

    const visit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    const closed = await doc.post(`/visits/${visit.id}/close`, {});
    assert.equal(closed.status, 303);
    const after = q.get(app.db, 'SELECT * FROM visits WHERE id = ?', visit.id);
    assert.equal(after.status, 'closed');
    const add = await doc.post(`/visits/${visit.id}/services`, { service_id: String(service.id) });
    assert.equal(add.status, 409);
  } finally { await app.close(); }
});

test('باتش المطالبات: أرقام إنفويس مرتبة وبتظهر في الكليمز', async () => {
  const app = await boot();
  try {
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const pending = q.all(app.db, `SELECT * FROM claims WHERE provider_id = ? AND batch_id IS NULL
      AND status IN ('received','calculated') ORDER BY id`, hospital.id);
    assert.ok(pending.length >= 2, 'محتاجين مطالبتين على الأقل للاختبار');
    pending.forEach((c) => confirmService(app.db, c.approval_request_id));

    // مطالبة مسددة أو مرفوضة مايصحّش تتقدّم في باتش
    const closed = q.get(app.db, `SELECT * FROM claims WHERE provider_id = ? AND batch_id IS NULL
      AND status IN ('paid','rejected') ORDER BY id LIMIT 1`, hospital.id);
    if (closed) {
      const hospClosed = new Client(app.base);
      await hospClosed.login('hospital@demo.local', PROVIDER_PASSWORD);
      const refused = await hospClosed.post('/batches', { claim_ids: [String(closed.id)] });
      assert.equal(refused.status, 400);
      const pageClosed = await hospClosed.get('/batches');
      assert.ok(!pageClosed.text.includes(`name="claim_ids" value="${closed.id}"`), 'المطالبة المقفولة ظاهرة كجاهزة للباتش');
    }

    const hosp = new Client(app.base);
    await hosp.login('hospital@demo.local', PROVIDER_PASSWORD);
    const page = await hosp.get('/batches');
    assert.equal(page.status, 200);

    const made = await hosp.post('/batches', {
      claim_ids: pending.slice(0, 2).map((c) => String(c.id)), note: 'باتش اختبار',
    });
    assert.equal(made.status, 303);

    const batch = q.get(app.db, 'SELECT * FROM claim_batches ORDER BY id DESC LIMIT 1');
    assert.match(batch.batch_no, /^BT-\d{4}-\d{4}$/);
    const batched = q.all(app.db, 'SELECT * FROM claims WHERE batch_id = ? ORDER BY batch_position', batch.id);
    assert.equal(batched.length, 2);
    assert.equal(batched[0].invoice_no, `${batch.batch_no}-01`);
    assert.equal(batched[1].invoice_no, `${batch.batch_no}-02`);

    // الكليمز بتعرض كود الخدمة وكود الكشف ورقم الإنفويس
    const claimsClient = new Client(app.base);
    await claimsClient.login('claims@demo.local');
    // الكليمز بتعرض المطالبات المجمعة بس، والفواتير جواها بتتفتح من صفحة المطالبة
    const list = await claimsClient.get('/claims');
    assert.ok(list.text.includes(batch.batch_no), 'المطالبة المجمعة ظاهرة في الكليمز');
    const batchPage = await claimsClient.get('/claims/batch/' + batch.id);
    assert.equal(batchPage.status, 200);
    assert.ok(batchPage.text.includes(batched[0].invoice_no), 'الفاتورة الأولى ظاهرة جوه المطالبة');
    assert.ok(batchPage.text.includes(batched[1].invoice_no), 'الفاتورة التانية ظاهرة جوه المطالبة');
    const detail = await claimsClient.get('/claims/' + batched[0].id);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes(batched[0].invoice_no));
    assert.ok(detail.text.includes(batch.batch_no));
    const req = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', batched[0].approval_request_id);
    assert.ok(detail.text.includes(req.service_code));
  } finally { await app.close(); }
});


// ===== نظام صرف الأدوية =====
const pharmacyClient = async (app) => {
  const c = new Client(app.base);
  await c.login('pharmacy@demo.local', PROVIDER_PASSWORD);
  return c;
};

test('الصيدلية: صرف بكود المشترك وموافقة مزمنة، وتوليد مطالبة وخصم من الكمية', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const pharmacy = q.get(app.db, "SELECT * FROM providers WHERE type = 'pharmacy'");
    const drug = q.get(app.db, "SELECT * FROM drugs WHERE code = 'DRG-0003'");

    // موافقة مسبقة سارية تغطي روشتة الأدوية
    const drugService = q.get(app.db, "SELECT * FROM services WHERE code = 'DRUG-30'");
    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await approvals.post('/preauth', {
      member_id: String(member.id), service_ids: [String(drugService.id)], provider_id: '',
      kind: 'chronic', valid_from: dayIso(0), valid_to: dayIso(150),
      monthly_count: '1', amount_cap: '3000', reason: 'علاج مزمن: صرف شهري.', notes: '', diagnosis_code: 'E10.9',
    });
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');

    const ph = await pharmacyClient(app);
    const screen = await ph.get(`/dispense/new?member=${member.employee_no}`);
    assert.equal(screen.status, 200);
    assert.ok(screen.text.includes(auth.auth_no), 'لازم تظهر الموافقة السارية');
    assert.ok(screen.text.includes(drug.code), 'لازم يظهر كود الدواء');

    const claimsBefore = q.get(app.db, 'SELECT COUNT(*) AS c FROM claims').c;
    const made = await ph.post('/dispense', {
      member_code: member.employee_no, pre_auth_id: String(auth.id),
      drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '1', [`times_${drug.id}`]: '2', [`days_${drug.id}`]: '15',
      note: 'صرف تجريبي',
    });
    assert.equal(made.status, 303);
    assert.match(made.location, /^\/dispense\/\d+$/);

    const disp = q.get(app.db, 'SELECT * FROM dispenses ORDER BY id DESC LIMIT 1');
    assert.match(disp.dispense_no, /^DSP-\d{4}-\d{4}$/);
    assert.equal(Number(disp.pharmacy_id), Number(pharmacy.id));
    assert.ok(Number(disp.patient_share_piasters) > 0);
    assert.ok(Number(disp.net_payable_piasters) > 0);

    const items = q.all(app.db, 'SELECT * FROM dispense_items WHERE dispense_id = ?', disp.id);
    assert.equal(items.length, 1);
    assert.equal(Number(items[0].total_units), 30);
    assert.equal(Number(items[0].quantity), Math.ceil(30 / Number(drug.pack_size)));

    const claim = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', disp.claim_id);
    assert.ok(claim, 'لازم تتولّد مطالبة');
    assert.equal(claim.status, 'calculated');
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM claims').c, claimsBefore + 1);

    const after = q.get(app.db, 'SELECT * FROM pre_authorizations WHERE id = ?', auth.id);
    assert.equal(Number(after.quantity_used), 1);
    assert.ok(Number(after.amount_used_piasters) > 0);

    // إيصال الصرف فيه الأكواد واللينكات
    const receipt = await ph.get(made.location);
    assert.equal(receipt.status, 200);
    assert.ok(receipt.text.includes(disp.dispense_no));
    assert.ok(receipt.text.includes(drug.code));
    assert.ok(receipt.text.includes(claim.claim_no));
    assert.ok(receipt.text.includes(auth.auth_no));

    // المشترك بيشوف صرفاته
    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    const mine = await memberClient.get('/member/dispenses');
    assert.equal(mine.status, 200);
    assert.ok(mine.text.includes(disp.dispense_no));
  } finally { await app.close(); }
});

test('الصيدلية: منع الصرف المكرر لنفس الروشتة ومنع تجاوز الكمية', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const drug = q.get(app.db, "SELECT * FROM drugs WHERE code = 'DRG-0004'");
    const drugService = q.get(app.db, "SELECT * FROM services WHERE code = 'DRUG-30'");

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await approvals.post('/preauth', {
      member_id: String(member.id), service_ids: [String(drugService.id)], provider_id: '',
      kind: 'chronic', valid_from: dayIso(0), valid_to: dayIso(150),
      monthly_count: '1', amount_cap: '3000', reason: 'علاج مزمن للاختبار.', notes: '', diagnosis_code: 'E10.9',
    });
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');
    const ph = await pharmacyClient(app);

    const first = await ph.post('/dispense', {
      member_code: member.employee_no, pre_auth_id: String(auth.id),
      drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '1', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '10', confirm_recent: '1',
    });
    assert.equal(first.status, 303);

    // نفس الروشتة تاني → مرفوض
    const second = await ph.post('/dispense', {
      member_code: member.employee_no, pre_auth_id: String(auth.id),
      drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '1', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '10', confirm_recent: '1',
    });
    assert.equal(second.status, 409);
    assert.ok(second.text.includes('already dispensed'));

    // موافقة كمية 1 واتصرفت → مرفوضة
    const auth2 = q.get(app.db, 'SELECT * FROM pre_authorizations WHERE id = ?', auth.id);
    assert.equal(Number(auth2.quantity_used), 1);
    const exhausted = await ph.post('/dispense', {
      member_code: member.employee_no, pre_auth_id: String(auth.id),
      drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '1', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '10', confirm_recent: '1',
    });
    assert.equal(exhausted.status, 409);
  } finally { await app.close(); }
});

test('الصيدلية: تنبيه الصرف الحديث لنفس الدواء ومحتاج تأكيد', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const drug = q.get(app.db, "SELECT * FROM drugs WHERE code = 'DRG-0007'");
    const ph = await pharmacyClient(app);

    const first = await ph.post('/dispense', {
      member_code: member.employee_no, drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '1', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '5',
      prescription_no: 'RX-TEST-1',
    });
    assert.equal(first.status, 303);

    const again = await ph.post('/dispense', {
      member_code: member.employee_no, drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '1', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '5',
      prescription_no: 'RX-TEST-2',
    });
    assert.equal(again.status, 409);
    assert.ok(again.text.includes('was dispensed before'));

    const confirmed = await ph.post('/dispense', {
      member_code: member.employee_no, drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '1', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '5',
      confirm_recent: '1', prescription_no: 'RX-TEST-3',
    });
    assert.equal(confirmed.status, 303);
  } finally { await app.close(); }
});

test('الصيدلية: الصرف لحساب الصيدلية بس، وكتالوج الأدوية عند الشبكة الطبية بس', async () => {
  const app = await boot();
  try {
    const drug = q.get(app.db, "SELECT * FROM drugs LIMIT 1");
    const hospital = new Client(app.base);
    await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);
    const denied = await hospital.get('/dispense/new');
    assert.equal(denied.status, 403);

    const member = new Client(app.base);
    await member.login('member@demo.local');
    // كتالوج الأدوية عند الشبكة الطبية بس
    const catalog = await member.get('/drugs');
    assert.equal(catalog.status, 403);
    const adminClient = new Client(app.base);
    await adminClient.login('admin@demo.local');
    const adminCatalog = await adminClient.get('/drugs');
    assert.equal(adminCatalog.status, 200);
    assert.ok(adminCatalog.text.includes(drug.code));
    assert.ok(adminCatalog.text.includes(drug.trade_name));

    const memberDispense = await member.get('/dispense');
    assert.equal(memberDispense.status, 403);

    const claims = new Client(app.base);
    await claims.login('claims@demo.local');
    const ledger = await claims.get('/dispense');
    assert.equal(ledger.status, 200);
    assert.ok(ledger.text.includes('DSP-'));
  } finally { await app.close(); }
});


// ===== الصلاحيات التفصيلية =====
const createStaff = async (app, admin, { email, preset, name = 'حساب اختبار', password = 'Staff@12345', role = 'approvals', providerId = null }) => {
  const res = await admin.post('/admin/users', {
    full_name: name, email, role, employee_no: '', password, provider_id: providerId ? String(providerId) : '',
    preset: preset || '',
  });
  return res;
};

test('الصلاحيات: قالب «موظف شبكة طبية» بيفتح الشبكة والأسعار بس', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const made = await createStaff(app, admin, { email: 'network@demo.local', preset: 'network_staff', name: 'موظف الشبكة' });
    assert.equal(made.status, 303);

    const staff = new Client(app.base);
    await staff.login('network@demo.local', 'Staff@12345');
    const home = await staff.get('/');
    assert.equal(home.status, 302);
    assert.ok(['/admin/providers', '/admin/prices', '/catalog'].includes(home.location), `home ${home.location}`);

    assert.equal((await staff.get('/admin/providers')).status, 200);
    assert.equal((await staff.get('/admin/prices')).status, 200);
    assert.equal((await staff.get('/catalog')).status, 200);
    assert.equal((await staff.get('/approvals')).status, 403);
    assert.equal((await staff.get('/claims')).status, 403);
    assert.equal((await staff.get('/admin/users')).status, 403);
    assert.equal((await staff.get('/preauth')).status, 403);

    const page = await staff.get('/admin/providers');
    const aside = (page.text.split('class="sidebar"')[1] || '').split('</aside>')[0];
    assert.ok(!aside.includes('href="/admin/users"'), 'مفيش بند المستخدمين في القائمة');
    assert.ok(!aside.includes('href="/approvals"'), 'مفيش بند الموافقات في القائمة');
    assert.ok(aside.includes('href="/admin/providers"'), 'لازم بند الشبكة');
  } finally { await app.close(); }
});

test('الصلاحيات: «استقبال موافقات» بيشوف طلبات الموافقة بس ومش بيصدر موافقات مسبقة', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    await createStaff(app, admin, { email: 'reception@demo.local', preset: 'approvals_reception', name: 'استقبال الموافقات' });

    const rec = new Client(app.base);
    await rec.login('reception@demo.local', 'Staff@12345');
    assert.equal((await rec.get('/approvals')).status, 200);
    assert.equal((await rec.get('/preauth')).status, 403);
    assert.equal((await rec.get('/claims')).status, 403);
    assert.equal((await rec.get('/visits')).status, 403);
    const page = await rec.get('/approvals');
    assert.ok(page.text.includes('href="/approvals"'));
    assert.ok(!page.text.includes('href="/preauth"'));
  } finally { await app.close(); }
});

test('الصلاحيات: المسؤول دايمًا كل الصلاحيات ومينفعش تتقفل، والتغيير بيتسجل', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const adminRow = q.get(app.db, "SELECT * FROM users WHERE email = 'admin@demo.local'");
    const locked = await admin.post(`/admin/users/${adminRow.id}/permissions`, { perm_requests: 'none' });
    assert.equal(locked.status, 409);
    const after = q.get(app.db, 'SELECT permissions FROM users WHERE id = ?', adminRow.id);
    assert.equal(after.permissions, null);

    // تعديل صلاحيات حساب عادي بيتسجل في سجل الحركات
    await createStaff(app, admin, { email: 'ops@demo.local', preset: 'approvals_reception', name: 'عمليات' });
    const staffRow = q.get(app.db, "SELECT * FROM users WHERE email = 'ops@demo.local'");
    const changed = await admin.post(`/admin/users/${staffRow.id}/permissions`, {
      perm_requests: 'edit', perm_visits: 'view', perm_documents: 'view',
    });
    assert.equal(changed.status, 303);
    const saved = q.get(app.db, 'SELECT permissions FROM users WHERE id = ?', staffRow.id);
    assert.deepEqual(JSON.parse(saved.permissions), { requests: 'edit', visits: 'view', documents: 'view' });
    const auditRow = q.get(app.db, `SELECT * FROM audit_events WHERE action = 'user.permissions_changed'
                                    AND entity_id = ? ORDER BY id DESC LIMIT 1`, String(staffRow.id));
    assert.ok(auditRow, 'التغيير لازم يتسجل في سجل الحركات');
    assert.ok(String(auditRow.details).includes('visits'));
  } finally { await app.close(); }
});

test('الصلاحيات: قالب «صيدلي» بيفتح الصرف بس', async () => {
  const app = await boot();
  try {
    const pharmacy = q.get(app.db, "SELECT * FROM providers WHERE type = 'pharmacy'");
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const made = await admin.post('/admin/users', {
      full_name: 'صيدلي تاني', email: 'pharmacist2@demo.local', role: 'provider',
      provider_id: String(pharmacy.id), password: 'Pharma@2026', preset: 'pharmacist',
    });
    assert.equal(made.status, 303);

    const ph = new Client(app.base);
    await ph.login('pharmacist2@demo.local', 'Pharma@2026');
    assert.equal((await ph.get('/dispense')).status, 200);
    assert.equal((await ph.get('/dispense/new')).status, 200);
    assert.equal((await ph.get('/approvals')).status, 403);
    assert.equal((await ph.get('/claims')).status, 403);
    assert.equal((await ph.get('/visits')).status, 403);
    assert.equal((await ph.get('/admin/users')).status, 403);
  } finally { await app.close(); }
});

test('كل الحسابات: كل بنود القائمة الجانبية بتفتح 200 من غير أخطاء', async () => {
  const app = await boot();
  const follow = async (client, path, depth = 0) => {
    const res = await client.get(path);
    if ([301, 302, 303, 307].includes(res.status) && res.location && depth < 2) return follow(client, res.location, depth + 1);
    return res;
  };
  const accounts = [
    ['admin@demo.local', PASSWORD, '/admin'],
    ['approvals@demo.local', PASSWORD, '/approvals'],
    ['claims@demo.local', PASSWORD, '/claims'],
    ['member@demo.local', PASSWORD, '/member'],
    ['hospital@demo.local', PROVIDER_PASSWORD, '/portal'],
    ['doctor.ortho@demo.local', PROVIDER_PASSWORD, '/portal'],
    ['pharmacy@demo.local', PROVIDER_PASSWORD, '/dispense'],
  ];
  try {
    for (const [email, password, home] of accounts) {
      const client = new Client(app.base);
      await client.login(email, password);
      const page = await client.get(home);
      assert.equal(page.status, 200, `${email} home ${home}`);
      const aside = (page.text.split('class="sidebar"')[1] || '').split('</aside>')[0];
      const hrefs = [...new Set([...aside.matchAll(/href="([^"#]+)"/g)].map((m) => m[1]))]
        .filter((h) => h.startsWith('/') && !h.startsWith('/login'));
      assert.ok(hrefs.length >= 3, `${email} لازم يكون عنده بنود`);
      for (const href of hrefs) {
        const res = await follow(client, href);
        assert.equal(res.status, 200, `${email} ${href} -> ${res.status}`);
      }
    }
  } finally { await app.close(); }
});


// ===== حساب الجرعة والعبوات =====
test('حساب العبوات: قرصين يوميًا 30 يوم = 60 قرص = 2 علبة، والقطرة والشراب بالحجم', async () => {
  const { computePack } = await import('../src/lib/drugs.js');
  const app = await boot();
  try {
    const concor = q.get(app.db, "SELECT * FROM drugs WHERE code = 'DRG-0001'");
    const drop = q.get(app.db, "SELECT * FROM drugs WHERE code = 'DRG-0009'");
    const syrup = q.get(app.db, "SELECT * FROM drugs WHERE code = 'DRG-0010'");

    // 1) قرصين في اليوم لمدة 30 يوم — العلبة 30 قرص
    const p1 = computePack(concor, { dosePerIntake: 2, timesPerDay: 1, days: 30 });
    assert.equal(p1.totalUnits, 60);
    assert.equal(p1.packs, 2);
    assert.equal(p1.packType, 'Box');

    // 2) قطرة: 1 قطرة × 3 مرات × 10 أيام = 30 قطرة — الزجاجة 5 مل × 20 قطرة/مل = 100 قطرة
    const p2 = computePack(drop, { dosePerIntake: 1, timesPerDay: 3, days: 10 });
    assert.equal(p2.totalUnits, 30);
    assert.equal(p2.capacity, 100);
    assert.equal(p2.packs, 1);

    // 3) شراب: 10 مل × 3 مرات × 7 أيام = 210 مل — الزجاجة 100 مل
    const p3 = computePack(syrup, { dosePerIntake: 10, timesPerDay: 3, days: 7 });
    assert.equal(p3.totalUnits, 210);
    assert.equal(p3.packs, 3);
    assert.equal(p3.extraUnits, 90);

    // والسعر بيتحسب على العدد الفعلي للعبوات
    const expected = Number(syrup.contract_price_piasters) * 3;
    assert.equal(expected, 22800);
  } finally { await app.close(); }
});

test('الصرف بالجرعة: بيتحسب على العبوات الكاملة وبيوقف لو المدة أكبر من المتبقي في الموافقة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const drug = q.get(app.db, "SELECT * FROM drugs WHERE code = 'DRG-0001'");
    const drugService = q.get(app.db, "SELECT * FROM services WHERE code = 'DRUG-30'");

    // موافقة مسبقة صرف واحد بس
    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    await approvals.post('/preauth', {
      member_id: String(member.id), service_ids: [String(drugService.id)], provider_id: '',
      kind: 'chronic', valid_from: dayIso(0), valid_to: endOfNextMonth(),
      monthly_count: '1', amount_cap: '3000', reason: 'صرف شهري واحد للاختبار.', notes: '', diagnosis_code: 'E10.9',
    });
    const auth = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');
    assert.equal(Number(auth.quantity_limit), 2);

    const ph = await pharmacyClient(app);
    // 60 يوم على موافقة فيها 2 صرف → مسموح (60 يوم = 2 صرف)
    const okRes = await ph.post('/dispense', {
      member_code: member.employee_no, pre_auth_id: String(auth.id),
      drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '2', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '60',
      confirm_recent: '1',
    });
    assert.equal(okRes.status, 303);
    const disp = q.get(app.db, 'SELECT * FROM dispenses ORDER BY id DESC LIMIT 1');
    const items = q.all(app.db, 'SELECT * FROM dispense_items WHERE dispense_id = ?', disp.id);
    assert.equal(Number(items[0].total_units), 120);
    assert.equal(Number(items[0].quantity), 4);
    const after = q.get(app.db, 'SELECT * FROM pre_authorizations WHERE id = ?', auth.id);
    assert.equal(Number(after.quantity_used), 2, 'الصرفتين اتخصموا');

    // موافقة تانية فيها صرف واحد ومدة 90 يوم → مرفوض بسبب المدة
    await approvals.post('/preauth', {
      member_id: String(member.id), service_ids: [String(drugService.id)], provider_id: '',
      kind: 'standard', valid_from: dayIso(0), valid_to: dayIso(20),
      quantity_limit: '1', amount_cap: '3000', reason: 'موافقة صرف واحد للاختبار.', notes: '', diagnosis_code: 'E10.9',
    });
    const auth2 = q.get(app.db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');
    const refused = await ph.post('/dispense', {
      member_code: member.employee_no, pre_auth_id: String(auth2.id),
      drug_ids: [String(drug.id)], [`dose_${drug.id}`]: '2', [`times_${drug.id}`]: '1', [`days_${drug.id}`]: '90',
      confirm_recent: '1',
    });
    assert.equal(refused.status, 409);
    assert.ok(refused.text.includes('greater than what remains'));
  } finally { await app.close(); }
});

// ===== الجلسات المتوازية (عرض حي على كذا لاب) =====
test('الجلسات: نفس الحساب على جهازين في نفس الوقت، وحسابات مختلفة من غير ما حد يطرد التاني', async () => {
  const app = await boot();
  try {
    // نفس المشترك داخل من جهازين
    const laptop1 = new Client(app.base);
    const laptop2 = new Client(app.base);
    await laptop1.login('member@demo.local');
    await laptop2.login('member@demo.local');
    assert.equal((await laptop1.get('/member')).status, 200);
    assert.equal((await laptop2.get('/member')).status, 200);
    assert.notEqual(laptop1.cookieHeader(), laptop2.cookieHeader(), 'كل جهاز ليه توكن جلسة مختلف');

    // حساب تاني بيدخل — مش بيأثر على الأول
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    assert.equal((await admin.get('/admin')).status, 200);
    assert.equal((await laptop1.get('/member')).status, 200, 'جلسة المشترك فضلت شغالة');

    // 5 جلسات لنفس الحساب في نفس الوقت
    const many = [];
    for (let i = 0; i < 5; i += 1) {
      const c = new Client(app.base);
      await c.login('hospital@demo.local', PROVIDER_PASSWORD);
      many.push(c);
    }
    for (const c of many) assert.equal((await c.get('/portal')).status, 200);

    // تغيير الصلاحيات بيطبق فورًا من غير خروج من الحساب
    const staff = new Client(app.base);
    await staff.login('approvals@demo.local');
    assert.equal((await staff.get('/preauth')).status, 200);
    const row = q.get(app.db, "SELECT * FROM users WHERE email = 'approvals@demo.local'");
    await admin.post(`/admin/users/${row.id}/permissions`, { perm_requests: 'edit' });
    assert.equal((await staff.get('/preauth')).status, 403, 'الصلاحية الجديدة اتطبقت على الجلسة القائمة');
    assert.equal((await staff.get('/approvals')).status, 200, 'الجلسة نفسها فضلت شغالة');

    // تغيير كلمة المرور بيسحب الجلسات المفتوحة (قرار أمني: تغيير الكلمة بيطرد أي جلسة قديمة)
    const memberRow = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    await admin.post(`/admin/users/${memberRow.id}/password`, { password: 'NewPass@12345' });
    const afterChange = await laptop1.get('/member');
    assert.equal([302, 303].includes(afterChange.status), true, 'الجلسة القديمة لازم تتقفل بعد تغيير الكلمة');
    const fresh = new Client(app.base);
    const oldPw = await fresh.login('member@demo.local', PASSWORD);
    assert.equal(oldPw.status, 401, 'الكلمة القديمة بقت مرفوضة');
    const newPw = new Client(app.base);
    const loginNew = await newPw.login('member@demo.local', 'NewPass@12345');
    assert.equal(loginNew.status, 302);
    assert.equal((await newPw.get('/member')).status, 200);
  } finally { await app.close(); }
});

// ===== v0.9.0: مساعد لكل حساب + محادثات المساعدين على كود الكشف =====
async function visitFixture(app) {
  const { createVisit, addServiceToVisit } = await import('../src/lib/visit.js');
  const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
  const hospital = q.get(app.db, "SELECT * FROM providers WHERE name LIKE '%Hospital%' LIMIT 1");
  const doctor = q.get(app.db, "SELECT * FROM users WHERE email = 'hospital@demo.local'");
  const lab = q.get(app.db, "SELECT * FROM services WHERE category = 'Labs' LIMIT 1");
  const visit = createVisit(app.db, {
    memberId: member.id, providerId: hospital.id, doctorId: doctor.id, visitDate: '2026-12-16',
    complaint: 'صداع مستمر', diagnosis: 'صداع توتري', plan: 'تحاليل صورة دم', userId: doctor.id,
  });
  addServiceToVisit(app.db, {
    visit: { ...visit, member_id: member.id, visit_no: visit.visitNo },
    service: lab, providerId: hospital.id, userId: doctor.id,
  });
  return { visit, lab, member, doctor };
}

test('مساعد المشترك بيسأل مساعد الدكتور عن كشف، ومساعد الدكتور بيرد بالبيانات المسموح بيها', async () => {
  const app = await boot();
  try {
    const { visit, lab } = await visitFixture(app);
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const asked = await member.post('/assistant/ask-results', {
      visit_code: visit.visitNo, question: 'عايز نتائج التحاليل بتاعة الكشف ده',
    });
    assert.equal(asked.status, 303);
    const ex = q.get(app.db, 'SELECT * FROM assistant_exchanges ORDER BY id DESC LIMIT 1');
    assert.ok(ex, 'المحادثة اتسجلت');
    assert.equal(ex.status, 'pending');
    assert.equal(ex.visit_no, visit.visitNo);

    const doctor = new Client(app.base);
    await doctor.login('hospital@demo.local', PROVIDER_PASSWORD);
    const inbox = await doctor.get('/assistant');
    assert.equal(inbox.status, 200);
    assert.ok(inbox.text.includes('عايز نتائج التحاليل'), 'السؤال ظاهر عند مساعد الدكتور');

    const answered = await doctor.post(`/assistant/exchanges/${ex.id}/answer`, {});
    assert.equal(answered.status, 303);
    const after = q.get(app.db, 'SELECT * FROM assistant_exchanges WHERE id = ?', ex.id);
    assert.equal(after.status, 'answered');
    assert.ok(after.response_text.includes(lab.name), 'الرد فيه اسم التحليل');
    assert.ok(after.response_text.includes(visit.visitNo), 'الرد مربوط بكود الكشف');
    assert.equal(after.engine, 'local');

    const seen = await member.get('/assistant');
    assert.equal(seen.status, 200);
    assert.ok(seen.text.includes(lab.name), 'المشترك شايف الرد');
  } finally { await app.close(); }
});

test('الدكتور بيكتب روشتة من نفس المحادثة فبتتضاف خدمة على الكشف', async () => {
  const app = await boot();
  try {
    const { visit } = await visitFixture(app);
    const member = new Client(app.base);
    await member.login('member@demo.local');
    await member.post('/assistant/ask-results', { visit_code: visit.visitNo, question: 'محتاج روشتة للصداع' });
    const ex = q.get(app.db, 'SELECT * FROM assistant_exchanges ORDER BY id DESC LIMIT 1');

    const doctor = new Client(app.base);
    await doctor.login('hospital@demo.local', PROVIDER_PASSWORD);
    const prescribed = await doctor.post(`/assistant/exchanges/${ex.id}/prescribe`, {
      drug_note: 'باراسيتامول 500 مجم — قرص كل 8 ساعات لمدة 5 أيام',
    });
    assert.equal(prescribed.status, 303);
    const after = q.get(app.db, 'SELECT * FROM assistant_exchanges WHERE id = ?', ex.id);
    assert.ok(after.drug_note.includes('باراسيتامول'));
    assert.ok(after.prescribed_service_id, 'خدمة الأدوية اتربطت بالمحادثة');
    const svc = q.get(app.db, 'SELECT * FROM approval_requests WHERE visit_id = ? AND source = ?', visit.id, 'assistant');
    assert.ok(svc, 'الروشتة اتضافت كخدمة على الكشف');
    assert.ok(svc.service_code, 'الخدمة ليها كود SVC');
  } finally { await app.close(); }
});

test('صلاحية المحادثة: كود غلط ميتقبلش، وغير صاحب الحساب ميردش، والمشترك ميشوفش سجل الإدارة', async () => {
  const app = await boot();
  try {
    const { visit } = await visitFixture(app);
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const bad = await member.post('/assistant/ask-results', { visit_code: 'VIS-9999-9999', question: 'عايز النتائج' });
    assert.equal(bad.status, 303);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM assistant_exchanges').c, 0, 'مفيش محادثة اتفتحت بكود غلط');

    await member.post('/assistant/ask-results', { visit_code: visit.visitNo, question: 'عايز النتائج' });
    const ex = q.get(app.db, 'SELECT * FROM assistant_exchanges ORDER BY id DESC LIMIT 1');
    const wrong = await member.post(`/assistant/exchanges/${ex.id}/answer`, {});
    assert.equal(wrong.status, 303);
    assert.equal(q.get(app.db, 'SELECT status FROM assistant_exchanges WHERE id = ?', ex.id).status, 'pending', 'المشترك ميقدرش يرد بدل مساعد الدكتور');

    const adminLogAsMember = await member.get('/admin/assistant-log');
    assert.ok([403, 302].includes(adminLogAsMember.status), 'المشترك ميشوفش سجل الإدارة');

    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const log = await admin.get('/admin/assistant-log');
    assert.equal(log.status, 200);
    assert.ok(log.text.includes(visit.visitNo), 'السجل فيه الكشف');
    assert.ok(log.text.includes('Assistant transcripts'));
  } finally { await app.close(); }
});

test('شخصية المساعد بتختلف بالدور ومحرك الرد قابل للتبديل', async () => {
  const { personaFor, engineName } = await import('../src/lib/assistant.js');
  const memberPersona = personaFor({ role: 'member', full_name: 'م' });
  const claimsPersona = personaFor({ role: 'claims', full_name: 'ك' });
  assert.notEqual(memberPersona.name, claimsPersona.name);
  assert.ok(memberPersona.can.length >= 3);
  assert.equal(engineName(), 'local');
  process.env.ASSISTANT_LLM_KEY = 'test-key';
  assert.equal(engineName(), 'llm');
  delete process.env.ASSISTANT_LLM_KEY;
  assert.equal(engineName(), 'local');
});

test('كشف عرض المساعدين: الرد فيه نتائج تحاليل وأشعة حقيقية مش «مفيش تحاليل»', async () => {
  const app = await boot();
  try {
    const { localAnswer } = await import('../src/lib/assistant.js');
    const { visitServices } = await import('../src/lib/visit.js');
    const visit = q.get(app.db, "SELECT * FROM visits WHERE visit_no = 'VIS-2026-0003'");
    assert.ok(visit, 'كشف العرض موجود في البذور');
    const out = localAnswer(app.db, {
      viewer: { id: visit.member_id, role: 'member' }, exchange: {}, visit, services: visitServices(app.db, visit.id),
    });
    assert.ok(out.text.includes('Lab results'), 'فيه قسم نتائج تحاليل');
    assert.ok(out.text.includes('Haemoglobin'), 'نتيجة صورة الدم مكتوبة');
    assert.ok(out.text.includes('Imaging'), 'فيه أشعة');
    assert.ok(out.text.includes('service code SVC-'), 'service codes are shown');
    assert.ok(!out.text.includes('No labs or imaging are recorded'), 'مش بيقول مفيش تحاليل');
  } finally { await app.close(); }
});

test('مسارات فورم المشترك بتفتح بـ GET من غير 404 (زي /member/requests)', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const list = await member.get('/member/requests');
    assert.equal(list.status, 200, '/member/requests لازم يفتح');
    assert.ok(list.text.includes('My requests'));
    assert.ok(list.text.includes('REQ-'));
    const neu = await member.get('/member/requests/new');
    assert.equal(neu.status, 200);
  } finally { await app.close(); }
});

test('إصلاحات جولة الكسر: كود مشترك غلط، عزل رسائل المساعد، محادثة مش موجودة، صلاحيات الوثائق', async () => {
  const app = await boot();
  try {
    // 1) كود مشترك غلط في شاشة الصرف: 400 برسالة واضحة (مش 404)
    const ph = new Client(app.base);
    await ph.login('pharmacy@demo.local', PROVIDER_PASSWORD);
    const bad = await ph.post('/dispense', {
      member_code: 'EMP-9999', drug_ids: '1', dose_1: '1', times_1: '1', days_1: '30',
    });
    assert.equal(bad.status, 400);
    assert.ok(bad.text.includes('Member code not found'), 'لازم رسالة تقول إن كود المشترك غلط');

    // 2) مشترك مايقدرش يبعت رسالة لحساب مشترك تاني من المساعد
    const me = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    q.run(app.db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, created_at)
                   VALUES (?,?,?,?,?,?)`,
    'other@demo.local', me.password_hash, 'مشترك تاني', 'member', 'EMP-2002', new Date().toISOString());
    const other = new Client(app.base);
    await other.login('other@demo.local');
    const toMember = await other.post('/assistant/actions/send', {
      peer_user_id: String(me.id), body: 'رسالة من حساب مشترك تاني',
    });
    assert.equal(toMember.status, 403);

    const claimsUser = q.get(app.db, "SELECT * FROM users WHERE role = 'claims'");
    const hospital = new Client(app.base);
    await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);
    const toStaff = await hospital.post('/assistant/actions/send', {
      peer_user_id: String(claimsUser.id), body: 'مطالبة محتاجة مراجعة سعر',
    });
    assert.equal(toStaff.status, 303, 'مقدم الخدمة لسه يقدر يبعت للفريق الداخلي');

    // 3) محادثة مساعد غير موجودة: 404 مش 500
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const missing = await member.post('/assistant/exchanges/999999/answer', {});
    assert.equal(missing.status, 404);

    // 4) صلاحية عرض بس على الوثائق: مايضيفش ومايراجعش
    q.run(app.db, 'UPDATE users SET permissions = ? WHERE email = ?',
      JSON.stringify({ documents: 'view' }), 'other@demo.local');
    assert.equal((await other.get('/documents')).status, 200);
    const req = q.get(app.db, 'SELECT * FROM approval_requests WHERE member_id = ? ORDER BY id LIMIT 1', me.id);
    const add = await other.post('/documents', {
      entity_type: 'request', entity_id: String(req.id), doc_type: 'other', title: 'محاولة إضافة مستند',
    });
    assert.equal(add.status, 403);

    // 5) مستند «مطلوب» مايتراجعش قبل ما صاحبه يرفعه
    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const requestedDoc = q.get(app.db, "SELECT * FROM documents WHERE status = 'requested' LIMIT 1");
    const review = await approvals.post(`/documents/${requestedDoc.id}/status`, { status: 'accepted' });
    assert.equal(review.status, 409);
  } finally { await app.close(); }
});
