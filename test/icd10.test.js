import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { searchIcd10, getIcd10, chapterFor, resolveDiagnosisCode, icd10Data } from '../src/db/icd10.js';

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

test('ICD-10: the WHO code list is loaded locally and the Arabic names stay empty', async () => {
  const app = await boot();
  try {
    const total = Number(q.get(app.db, 'SELECT COUNT(*) AS n FROM icd10_codes').n);
    assert.ok(total > 10000, `the list should hold the WHO core codes, got ${total}`);
    assert.equal(total, icd10Data().length);
    const withAr = Number(q.get(app.db, "SELECT COUNT(*) AS n FROM icd10_codes WHERE name_ar IS NOT NULL AND name_ar <> ''").n);
    assert.equal(withAr, 0, 'name_ar must stay empty for now');
    assert.equal(getIcd10(app.db, 'M54.5').name_en, 'Low back pain');
    assert.equal(getIcd10(app.db, 'I10').name_en, 'Essential (primary) hypertension');
    assert.equal(getIcd10(app.db, 'm54.5').code, 'M54.5', 'lookup is case-insensitive');
    assert.equal(chapterFor('M54.5'), 'Diseases of the musculoskeletal system and connective tissue');
    assert.equal(chapterFor('H66.9'), 'Diseases of the ear and mastoid process');
    assert.equal(chapterFor('D50.9'), 'Diseases of the blood and blood-forming organs and certain disorders involving the immune mechanism');
  } finally { await app.close(); }
});

test('ICD-10: search works by code prefix and by words in the English name', async () => {
  const app = await boot();
  try {
    const byCode = searchIcd10(app.db, 'M54');
    assert.ok(byCode.some((r) => r.code === 'M54.5'), 'code prefix search finds M54.5');
    const byName = searchIcd10(app.db, 'low back pain');
    assert.ok(byName.some((r) => r.code === 'M54.5'), 'name search finds M54.5');
    const byWord = searchIcd10(app.db, 'hypertension');
    assert.ok(byWord.some((r) => r.code === 'I10'));
    assert.equal(searchIcd10(app.db, '').length, 0, 'an empty term returns nothing');
    assert.throws(() => resolveDiagnosisCode(app.db, 'ZZ99.9'), (err) => err.status === 400);
    assert.equal(resolveDiagnosisCode(app.db, ''), null, 'an empty code is allowed');
    assert.equal(resolveDiagnosisCode(app.db, 'i10'), 'I10');
  } finally { await app.close(); }
});

test('ICD-10: an encounter saves the diagnosis code and shows it with its name', async () => {
  const app = await boot();
  try {
    const ortho = new Client(app.base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const form = await ortho.get('/visits/new');
    assert.equal(form.status, 200);
    assert.ok(form.text.includes('Diagnosis code (ICD-10)'), 'the encounter form has the ICD-10 field');

    const created = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: '2026-12-18',
      complaint: 'Lower back pain for two weeks', diagnosis: 'Mechanical low back pain',
      diagnosis_code: 'M54.5', plan: 'Analgesia and physiotherapy',
    });
    assert.equal(created.status, 303, `status=${created.status} ${created.text.slice(0, 200)}`);
    const visit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(visit.diagnosis_code, 'M54.5');

    const page = await ortho.get(`/visits/${visit.id}`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('M54.5'), 'the code is on the encounter page');
    assert.ok(page.text.includes('Low back pain'), 'the diagnosis name is on the encounter page');
  } finally { await app.close(); }
});

test('ICD-10: an unknown code is rejected with a clear message', async () => {
  const app = await boot();
  try {
    const ortho = new Client(app.base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const before = Number(q.get(app.db, 'SELECT COUNT(*) AS n FROM visits').n);
    const res = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: '2026-12-18',
      complaint: 'Headache', diagnosis: 'Headache', diagnosis_code: 'ZZ99.9', plan: 'Observation',
    });
    assert.equal(res.status, 400);
    assert.ok(res.text.includes('is not in the ICD-10 list'), 'the message names the problem');
    assert.ok(res.text.includes('Closest codes') || res.text.includes('ZZ99'), 'the message helps pick a valid code');
    assert.equal(Number(q.get(app.db, 'SELECT COUNT(*) AS n FROM visits').n), before, 'nothing was created');
  } finally { await app.close(); }
});

test('ICD-10: a provider request carries the code through to the claim and the report', async () => {
  const app = await boot();
  try {
    const hospital = new Client(app.base);
    await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");

    const created = await hospital.post('/portal/requests', {
      member_id: String(member.id), service_id: String(service.id), amount: '150',
      diagnosis: 'Follow-up blood count for chronic anaemia', diagnosis_code: 'D50.9',
    });
    assert.equal(created.status, 303, `status=${created.status} ${created.text.slice(0, 200)}`);
    const req = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(req.diagnosis_code, 'D50.9');

    const approvals = new Client(app.base);
    await approvals.login('approvals@demo.local');
    const detail = await approvals.get(`/approvals/${req.id}`);
    assert.ok(detail.text.includes('D50.9'), 'the request page shows the code');
    assert.ok(detail.text.includes('Iron deficiency anaemia'), 'the request page shows the diagnosis name');

    // Approve it when it is still pending (a service with no pre-approval need is auto-approved),
    // then check the claim page carries the same code
    if (req.status === 'pending') {
      const decided = await approvals.post(`/approvals/${req.id}/decide`, { action: 'approve', reason: 'Meets the schedule.' });
      assert.equal(decided.status, 303);
    } else {
      assert.equal(req.status, 'approved');
    }
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', req.id);
    assert.ok(claim, 'a claim was created');
    const claims = new Client(app.base);
    await claims.login('claims@demo.local');
    const claimPage = await claims.get(`/claims/${claim.id}`);
    assert.equal(claimPage.status, 200, 'the claim page opens for Claims');
    assert.ok(claimPage.text.includes('D50.9'), 'the claim page shows the code');

    const adminForReport = new Client(app.base);
    await adminForReport.login('admin@demo.local');
    const report = await adminForReport.get('/reports/diagnoses?days=365');
    assert.equal(report.status, 200);
    assert.ok(report.text.includes('Diagnosis report'), 'the report renders');
    assert.ok(report.text.includes('D50.9'), 'the report groups by the code');
  } finally { await app.close(); }
});

test('ICD-10: the admin code list screen reports what is loaded', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');
    const page = await admin.get('/admin/icd10');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('WHO core ICD-10'), 'the screen names the source');
    assert.ok(page.text.includes('Diseases of the musculoskeletal system'), 'chapters are listed');
    const search = await admin.get('/icd10/search?q=migraine');
    assert.equal(search.status, 200);
    const data = JSON.parse(search.text);
    assert.ok(data.results.length >= 1, 'the search endpoint answers');
    assert.ok(data.results.every((r) => r.code && r.name_en), 'each result has a code and a name');
  } finally { await app.close(); }
});
