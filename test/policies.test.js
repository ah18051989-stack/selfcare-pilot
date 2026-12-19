import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { coverageFor, policyState, decideException, memberPolicy } from '../src/lib/policies.js';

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
  async post(path, form = {}) {
    if (!this.csrf) await this.get('/');
    const res = await this.raw(path, { method: 'POST', form: { _csrf: this.csrf, ...form } });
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

test('policies: the seed carries a company, a valid policy, a contract and a linked member', async () => {
  const app = await boot();
  try {
    const company = q.get(app.db, 'SELECT * FROM companies LIMIT 1');
    assert.ok(company, 'a company is seeded');
    const policy = q.get(app.db, 'SELECT * FROM policies LIMIT 1');
    assert.ok(policy, 'a policy is seeded');
    assert.equal(policyState(policy), 'active');
    assert.ok(Number(policy.pool_piasters) > 0, 'the policy has an exception pool');
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    assert.equal(Number(member.policy_id), Number(policy.id), 'the member is linked to the policy');
    assert.equal(member.gender, 'male');
    const covered = q.get(app.db, "SELECT * FROM policy_coverages WHERE policy_id = ? AND coverage = 'covered' LIMIT 1", policy.id);
    assert.ok(covered, 'the contract has covered rules');
    const excluded = q.get(app.db, "SELECT * FROM policy_coverages WHERE policy_id = ? AND coverage = 'excluded' LIMIT 1", policy.id);
    assert.ok(excluded, 'the contract has an exclusion');
  } finally { await app.close(); }
});

test('policies: coverage follows the contract, and a service rule beats a category rule', async () => {
  const app = await boot();
  try {
    const policy = q.get(app.db, 'SELECT * FROM policies LIMIT 1');
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const immuno = q.get(app.db, "SELECT * FROM services WHERE code = 'IMMUNO-01'");
    assert.equal(coverageFor(app.db, policy.id, consult).covered, true, 'a covered category is covered');
    assert.equal(coverageFor(app.db, policy.id, immuno).covered, false, 'the excluded category is not covered');

    // a service-level rule overrides its category
    q.run(app.db, `INSERT INTO policy_coverages (policy_id, scope, service_id, coverage, note)
                   VALUES (?, 'service', ?, 'excluded', 'Excluded for this plan.')`, policy.id, consult.id);
    assert.equal(coverageFor(app.db, policy.id, consult).covered, false, 'the service rule wins');
  } finally { await app.close(); }
});

test('policies: an expired policy blocks new requests with a clear message', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    q.run(app.db, "UPDATE policies SET end_date = '2020-01-01', auto_renew = 0 WHERE id = ?", member.policy_id);
    const client = new Client(app.base);
    await client.login('member@demo.local');
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const provider = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const before = Number(q.get(app.db, 'SELECT COUNT(*) AS n FROM approval_requests').n);
    const res = await client.post('/member/requests', {
      service_id: String(service.id), provider_id: String(provider.id),
      medical_recommendation: 'Blood count follow-up for the policy test', estimated_amount: '150',
    });
    assert.equal(res.status, 400);
    assert.ok(res.text.includes('expired'), 'the message says the policy expired');
    assert.equal(Number(q.get(app.db, 'SELECT COUNT(*) AS n FROM approval_requests').n), before, 'nothing was created');
  } finally { await app.close(); }
});

test('policies: an expired policy renews itself by its term when auto_renew is on', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    q.run(app.db, "UPDATE policies SET end_date = '2025-01-31', start_date = '2024-02-01' WHERE id = ?", member.policy_id);
    const policy = q.get(app.db, 'SELECT * FROM policies WHERE id = ?', member.policy_id);
    const client = new Client(app.base);
    await client.login('member@demo.local');
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const provider = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const res = await client.post('/member/requests', {
      service_id: String(service.id), provider_id: String(provider.id),
      medical_recommendation: 'Blood count follow-up after the renewal', estimated_amount: '150',
    });
    assert.equal(res.status, 303, `status=${res.status} ${res.text.slice(0, 160)}`);
    const after = q.get(app.db, 'SELECT * FROM policies WHERE id = ?', policy.id);
    assert.ok(after.end_date > policy.end_date, 'the policy end date moved forward');
    const audit = q.get(app.db, "SELECT * FROM audit_events WHERE action = 'policy.renewed' ORDER BY id DESC LIMIT 1");
    assert.ok(audit, 'the renewal is in the audit log');
  } finally { await app.close(); }
});

test('policies: a women-only service is auto-rejected for a male member with a clear reason', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    assert.equal(member.gender, 'male');
    const obgyn = q.get(app.db, "SELECT * FROM services WHERE code = 'OBGYN-US'");
    assert.equal(obgyn.gender_restriction, 'female');
    const provider = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");
    const client = new Client(app.base);
    await client.login('member@demo.local');
    const res = await client.post('/member/requests', {
      service_id: String(obgyn.id), provider_id: String(provider.id),
      medical_recommendation: 'Pelvic ultrasound request from a male account', estimated_amount: '600',
    });
    // الطلب بيتسجل مرفوض أوتوماتيك بسبب واضح، ومابيدخلش طابور الموافقات
    assert.ok([302, 303].includes(res.status), 'auto-rejected and redirected, got ' + res.status + ' ' + res.text.slice(0, 200).replace(/\s+/g, ' '));
    const created = q.get(app.db, `SELECT * FROM approval_requests WHERE member_id = ? AND service_id = ?
                                   ORDER BY id DESC LIMIT 1`, member.id, obgyn.id);
    assert.equal(created.status, 'rejected', 'الطلب مرفوض أوتوماتيك');
    assert.ok(created.decision_reason && created.decision_reason.length > 10, 'السبب مكتوب على الطلب: ' + (created.decision_reason || 'لا شيء'));
  } finally { await app.close(); }
});

test('policies: a non-covered service waits for the policy owner, and approving the exception opens it', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const policy = q.get(app.db, 'SELECT * FROM policies WHERE id = ?', member.policy_id);
    const immuno = q.get(app.db, "SELECT * FROM services WHERE code = 'IMMUNO-01'");
    const provider = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");

    const client = new Client(app.base);
    await client.login('member@demo.local');
    const made = await client.post('/member/requests', {
      service_id: String(immuno.id), provider_id: String(provider.id),
      medical_recommendation: 'Immunology therapy request for the policy test', estimated_amount: '2500',
    });
    assert.equal(made.status, 303, `status=${made.status} ${made.text.slice(0, 200)}`);

    const request = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(request.status, 'pending');
    assert.ok(String(request.decision_reason).includes('waiting for a policy exception'), request.decision_reason);
    const exception = q.get(app.db, 'SELECT * FROM policy_exceptions ORDER BY id DESC LIMIT 1');
    assert.ok(exception, 'an exception was created');
    assert.equal(exception.status, 'pending');
    assert.equal(Number(exception.request_id), Number(request.id), 'the exception is tied to this request');

    // the policy owner sees it and approves it
    const owner = new Client(app.base);
    await owner.login('policy@demo.local');
    const inbox = await owner.get('/policy/exceptions?status=pending');
    assert.equal(inbox.status, 200);
    assert.ok(inbox.text.includes('Immunology therapy session'), 'the exception is listed for the owner');
    const decided = await owner.post(`/policy/exceptions/${exception.id}/decide`, { action: 'approve' });
    assert.equal(decided.status, 303);

    const after = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', request.id);
    assert.equal(after.status, 'approved', 'the request is approved with the exception');
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', request.id);
    assert.ok(claim, 'a claim was created');
    const pool = q.get(app.db, 'SELECT pool_used_piasters FROM policies WHERE id = ?', policy.id);
    assert.ok(Number(pool.pool_used_piasters) > 0, 'the pool was charged at approval');
  } finally { await app.close(); }
});

test('policies: rejecting an exception rejects the request and leaves the pool alone', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const policy = q.get(app.db, 'SELECT * FROM policies WHERE id = ?', member.policy_id);
    const immuno = q.get(app.db, "SELECT * FROM services WHERE code = 'IMMUNO-01'");
    const provider = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const client = new Client(app.base);
    await client.login('member@demo.local');
    await client.post('/member/requests', {
      service_id: String(immuno.id), provider_id: String(provider.id),
      medical_recommendation: 'Immunology therapy request to be rejected', estimated_amount: '2500',
    });
    const request = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    const exception = q.get(app.db, 'SELECT * FROM policy_exceptions ORDER BY id DESC LIMIT 1');

    const owner = new Client(app.base);
    await owner.login('policy@demo.local');
    const decided = await owner.post(`/policy/exceptions/${exception.id}/decide`, {
      action: 'reject', reason: 'Not medically justified for this plan.',
    });
    assert.equal(decided.status, 303);
    const after = q.get(app.db, 'SELECT * FROM approval_requests WHERE id = ?', request.id);
    assert.equal(after.status, 'rejected');
    const pool = q.get(app.db, 'SELECT pool_used_piasters FROM policies WHERE id = ?', policy.id);
    assert.equal(Number(pool.pool_used_piasters), 0, 'nothing was taken from the pool');
  } finally { await app.close(); }
});

test('policies: the pool cannot be overdrawn', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const policy = q.get(app.db, 'SELECT * FROM policies WHERE id = ?', member.policy_id);
    const immuno = q.get(app.db, "SELECT * FROM services WHERE code = 'IMMUNO-01'");
    q.run(app.db, 'UPDATE policies SET pool_piasters = 1000 WHERE id = ?', policy.id);
    const ins = q.run(app.db, `INSERT INTO policy_exceptions (policy_id, member_id, service_id, amount_piasters, status, created_at)
                              VALUES (?,?,?,?, 'pending', ?)`, policy.id, member.id, immuno.id, 5000, new Date().toISOString());
    assert.throws(() => decideException(app.db, { exceptionId: ins.lastId, status: 'approved', userId: 1 }),
      (err) => err.status === 409);
  } finally { await app.close(); }
});

test('policies admin: the screens list the company, the policy and the contract', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const list = await admin.get('/admin/policies');
    assert.equal(list.status, 200);
    assert.ok(list.text.includes('Nile Industries'), 'the company is listed');
    assert.ok(list.text.includes('POL-2026-0001'), 'the policy is listed');
    const policy = q.get(app.db, 'SELECT * FROM policies LIMIT 1');
    const detail = await admin.get(`/admin/policies/${policy.id}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.text.includes('Immunology'), 'the contract rules are shown');
  } finally { await app.close(); }
});

test('policies admin: creating a company and a policy computes the end date from the term', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const made = await admin.post('/admin/companies', { name: 'Delta Foods', code: 'DELTA', contact_email: 'hr@delta.example' });
    assert.equal(made.status, 303);
    const company = q.get(app.db, "SELECT * FROM companies WHERE code = 'DELTA'");
    assert.ok(company, 'the company was created');

    const created = await admin.post('/admin/policies', {
      company_id: String(company.id), policy_no: 'POL-2027-0100', name: 'Delta Standard',
      start_date: '2027-03-01', term_months: '12', pool: '25000', auto_renew: '1',
    });
    assert.equal(created.status, 303);
    const policy = q.get(app.db, "SELECT * FROM policies WHERE policy_no = 'POL-2027-0100'");
    assert.ok(policy, 'the policy was created');
    assert.equal(policy.start_date, '2027-03-01');
    assert.equal(policy.end_date, '2028-02-29', 'twelve months minus a day, through the leap day');
    assert.equal(Number(policy.pool_piasters), 2500000);
    assert.equal(Number(policy.auto_renew), 1);
  } finally { await app.close(); }
});

test('policies admin: a contract rule saved from the screen changes the coverage', async () => {
  const app = await boot();
  try {
    const policy = q.get(app.db, 'SELECT * FROM policies LIMIT 1');
    const lab = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const saved = await admin.post(`/admin/policies/${policy.id}/coverage`, {
      scope: 'service', service_id: String(lab.id), coverage: 'excluded', note: 'Lab work outside the annual check.',
    });
    assert.equal(saved.status, 303);
    const rule = q.get(app.db, "SELECT * FROM policy_coverages WHERE policy_id = ? AND service_id = ?", policy.id, lab.id);
    assert.ok(rule, 'the rule was stored');
    assert.equal(rule.coverage, 'excluded');
    const { coverageFor } = await import('../src/lib/policies.js');
    assert.equal(coverageFor(app.db, policy.id, lab).covered, false, 'the service rule wins over the covered category');
  } finally { await app.close(); }
});

test('policies admin: a member can be linked to a policy with a gender', async () => {
  const app = await boot();
  try {
    const policy = q.get(app.db, 'SELECT * FROM policies LIMIT 1');
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    q.run(app.db, 'UPDATE users SET policy_id = NULL, gender = NULL WHERE id = ?', member.id);
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const res = await admin.post(`/admin/policies/${policy.id}/members`, { member_id: String(member.id), gender: 'female' });
    assert.equal(res.status, 303);
    const after = q.get(app.db, 'SELECT * FROM users WHERE id = ?', member.id);
    assert.equal(Number(after.policy_id), Number(policy.id));
    assert.equal(after.gender, 'female');
  } finally { await app.close(); }
});

test('policies admin: only staff with the policies module reach the screens', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const blocked = await member.get('/admin/policies');
    assert.equal(blocked.status, 403, 'a member is refused');
    const claims = new Client(app.base);
    await claims.login('claims@demo.local');
    const claimsView = await claims.get('/admin/policies');
    assert.equal(claimsView.status, 403, 'the claims role has no policies module by default');
  } finally { await app.close(); }
});

test('dashboard: the average decision time is in hours, from real decisions only', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const res = await admin.get('/admin');
    assert.equal(res.status, 200);
    const shown = res.text.match(/Average decision time<\/div><div class="value sm">([^<]*)</);
    assert.ok(shown, 'the metric is on the dashboard');
    const value = shown[1].trim();
    assert.ok(value === '—' || /^\d+(\.\d)?\s*h$/.test(value), `unexpected value: ${value}`);
    if (value !== '—') {
      const hours = Number(value.replace('h', '').trim());
      assert.ok(hours >= 0 && hours < 8760, `decision time looks impossible: ${value}`);
    }
    // a decision dated before the request must never produce a negative or huge number
    q.run(app.db, "UPDATE approval_requests SET decided_at = '2000-01-01T00:00:00Z', created_at = '2026-12-18T00:00:00Z' WHERE status = 'approved'");
    const res2 = await admin.get('/admin');
    assert.equal(res2.status, 200);
    const shown2 = res2.text.match(/Average decision time<\/div><div class="value sm">([^<]*)</);
    assert.ok(shown2, 'the metric still renders');
    assert.ok(!/^-/.test(shown2[1].trim()), 'no negative duration is shown');
  } finally { await app.close(); }
});
