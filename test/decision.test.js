// اختبارات مساعد الموافقات: الاقتراح والأسباب والمصادر، والشاشة، والمحادثة.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { decisionBrief, adviceText } from '../src/lib/decision.js';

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

test('مساعد الموافقات: الطلب اللي فيه مستند مطلوب بيقترح طلب مستندات وبيقول المصدر', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const mri = svc(app.db, 'RAD-MRI');
    const hospital = prov(app.db, 'hospital');
    const req = q.get(app.db, `SELECT * FROM approval_requests WHERE member_id = ? AND service_id = ? AND provider_id = ?
                               AND status = 'pending' ORDER BY id LIMIT 1`, member.id, mri.id, hospital.id);
  assert.ok(req, 'the seed must contain a pending MRI request at the hospital');

    const brief = decisionBrief(app.db, req.id);
    assert.equal(brief.advice.verdict, 'request_documents');
    assert.ok(brief.docs.pending.length >= 1);
  assert.ok(brief.reasons.some((r) => r.source === 'Documents' && r.text.includes('A document is still required')));
    // كل سبب لازم يكون جنبه مصدر
    assert.ok(brief.reasons.every((r) => r.source && r.text));
    // سعر الطلب = قائمة أسعار المستشفى
    assert.equal(brief.price.source, 'provider');
    assert.equal(brief.price.delta, 0);

    const text = adviceText(brief);
  assert.ok(text.includes('What I based this on'));
  assert.ok(text.includes('[source:'));
  assert.ok(text.includes('The final decision is yours'));
  } finally { await app.close(); }
});

test('مساعد الموافقات: موافقة مسبقة سارية بتظهر بالرقم والمتبقي، والاقتراح موافقة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const physio = svc(app.db, 'PHYSIO-06');
    const hospital = prov(app.db, 'hospital');
    const now = new Date().toISOString();
    const ins = q.run(app.db, `INSERT INTO approval_requests
      (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
       unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?, 'pending', ?, 'member', ?, ?)`,
    'REQ-TEST-AUTH', member.id, physio.id, hospital.id, 'جلسات علاج طبيعي بعد إصابة', 125000, 125000, 0, member.id, now, now);

    const brief = decisionBrief(app.db, ins.lastId);
    // فيه طلب تاني على نفس الخدمة لسه مفتوح في آخر 30 يوم → المساعد بيرفع علم مراجعة
    assert.equal(brief.advice.verdict, 'review');
  assert.ok(brief.duplicate, 'it must find the duplicate request');
  assert.ok(brief.reasons.some((r) => r.text.includes('in the last 30 days')));

    // بعد ما الطلب القديم يتقرر (مرفوض)، الاقتراح بيرجع موافقة بموجب الموافقة المسبقة
    q.run(app.db, "UPDATE approval_requests SET status = 'rejected' WHERE service_id = ? AND id <> ?", physio.id, ins.lastId);
    const after = decisionBrief(app.db, ins.lastId);
    assert.equal(after.advice.verdict, 'approve');
  assert.ok(after.usableAuth, 'it must find an active pre-approval');
    assert.match(after.usableAuth.auth_no, /^PA-\d{4}-\d{4}$/);
    assert.ok(after.reasons[0].text.includes(after.usableAuth.auth_no));
  assert.equal(after.reasons[0].source, `Pre-approval ${after.usableAuth.auth_no}`);
    assert.ok(after.auths.length >= 1);
  } finally { await app.close(); }
});

test('مساعد الموافقات: تجاوز الحد السنوي بيرفع علم ويحوّل الاقتراح لمراجعة', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const surg = svc(app.db, 'SURG-APP');
    const hospital = prov(app.db, 'hospital');
    const now = new Date().toISOString();
    const ins = q.run(app.db, `INSERT INTO approval_requests
      (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
       unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?, 'pending', ?, 'member', ?, ?)`,
    'REQ-TEST-LIMIT', member.id, surg.id, hospital.id, 'استئصال زائدة - حالة جديدة', 1800000, 1850000, 0, member.id, now, now);

    const brief = decisionBrief(app.db, ins.lastId);
    assert.equal(brief.usage.limit, 1);
    assert.ok(brief.usage.used > brief.usage.limit);
    assert.equal(brief.usage.overLimit, true);
    assert.equal(brief.advice.verdict, 'review');
  assert.ok(brief.reasons.some((r) => r.tone === 'bad' && r.text.includes('uses allowed per year')));
  } finally { await app.close(); }
});

test('مساعد الموافقات: الشاشة بتعرض الاقتراح بخطوات ومصادر، والمحادثة بتسجّل الاقتراح', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const mri = svc(app.db, 'RAD-MRI');
    const hospital = prov(app.db, 'hospital');
    const req = q.get(app.db, `SELECT * FROM approval_requests WHERE member_id = ? AND service_id = ? AND provider_id = ?
                               AND status = 'pending' ORDER BY id LIMIT 1`, member.id, mri.id, hospital.id);

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const page = await approvals.get(`/approvals/${req.id}`);
    assert.equal(page.status, 200);
  assert.ok(page.text.includes('Assistant suggestion — Hakim'));
  assert.ok(page.text.includes('What this suggestion is based on'));
  assert.ok(page.text.includes('Source:'));
  assert.ok(page.text.includes('The final decision is yours'));

    // الاقتراح من المحادثة
    const assistant = await approvals.get('/assistant');
    assert.equal(assistant.status, 200);
  assert.ok(assistant.text.includes('Suggest a decision on a request'));
    const made = await approvals.post('/assistant/actions/advise', { request_id: String(req.id) });
    assert.equal(made.status, 303);
    const thread = await approvals.get(made.location);
  assert.ok(thread.text.includes('What I based this on'));
  assert.ok(thread.text.includes('The final decision is yours'));

    // سؤال بالرقم في المحادثة
    const asked = await approvals.post('/assistant/message', { body: `رأيك في ${req.request_no}؟` });
    assert.equal(asked.status, 303);
    const after = await approvals.get(asked.location);
  assert.ok(after.text.includes('Suggestion:'));

    // المشترك مايقدرش يستخدم مساعد الموافقات
    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    const denied = await memberClient.post('/assistant/actions/advise', { request_id: String(req.id) });
    assert.equal(denied.status, 403);
  } finally { await app.close(); }
});
