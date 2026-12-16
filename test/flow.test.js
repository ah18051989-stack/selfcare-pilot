import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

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

test('البذور: 7 مستخدمين، 6 مقدمي خدمة، 6 خدمات، 11 طلب، 6 مطالبات', async () => {
  const app = await boot();
  try {
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM users').c, 7);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM providers').c, 6);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM providers WHERE type = ?', 'doctor').c, 2);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM users WHERE role = ?', 'provider').c, 3);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM services').c, 6);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM approval_requests').c, 11);
    assert.equal(q.get(app.db, 'SELECT COUNT(*) AS c FROM claims').c, 6);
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
    const ortho = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'د. أحمد%'");
    const internal = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'د. منى%'");

    const hospitalClient = new Client(app.base);
    await hospitalClient.login('hospital@demo.local', PROVIDER_PASSWORD);
    const list = await hospitalClient.get('/portal/requests?tab=all');
    assert.equal(list.status, 200);
    // طلبات المستشفى نفسه + طلبات الطبيبين التابعين
    const hospitalReq = q.get(app.db, 'SELECT request_no FROM approval_requests WHERE provider_id = ? LIMIT 1', hospital.id);
    const orthoReq = q.get(app.db, 'SELECT request_no FROM approval_requests WHERE provider_id = ? LIMIT 1', ortho.id);
    const internalReq = q.get(app.db, 'SELECT request_no FROM approval_requests WHERE provider_id = ? LIMIT 1', internal.id);
    assert.ok(list.text.includes(hospitalReq.request_no));
    assert.ok(list.text.includes(orthoReq.request_no));
    assert.ok(list.text.includes(internalReq.request_no));

    const orthoClient = new Client(app.base);
    await orthoClient.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const orthoList = await orthoClient.get('/portal/requests?tab=all');
    assert.ok(orthoList.text.includes(orthoReq.request_no));
    assert.ok(!orthoList.text.includes(hospitalReq.request_no));
    // الطبيب مش بيشوف طلب مستشفى تاني حتى باللينك المباشر
    const hospitalRequestRow = q.get(app.db, 'SELECT id FROM approval_requests WHERE provider_id = ? LIMIT 1', hospital.id);
    const peek = await orthoClient.get(`/portal/requests/${hospitalRequestRow.id}`);
    assert.equal(peek.status, 404);

    // المستشفى بتشوف مطالباتها ومطالبات أطبائها
    const claimsPage = await hospitalClient.get('/portal/claims?tab=all');
    assert.equal(claimsPage.status, 200);
    assert.ok(claimsPage.text.includes('CLM-'));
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
    const inbox = q.get(app.db, "SELECT COUNT(*) AS c FROM notifications WHERE title = 'طلب موافقة جديد'");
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
    assert.ok(q.get(app.db, "SELECT COUNT(*) AS c FROM notifications WHERE user_id = (SELECT id FROM users WHERE role='member') AND title LIKE 'تمت الموافقة%'").c >= 1);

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
    // فاتورة 500 على سعر تعاقد 400: محتسب 400، خصم 100، إداري 20، تحمل 80 (20% من 400)، صافي 300
    assert.equal(c2.status, 'calculated');
    assert.equal(c2.billable_piasters, 40000);
    assert.equal(c2.discount_piasters, 10000);
    assert.equal(c2.admin_fee_piasters, 2000);
    assert.equal(c2.patient_share_piasters, 8000);
    assert.equal(c2.net_payable_piasters, 30000);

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
    assert.equal(c4.paid_piasters, 30000);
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
