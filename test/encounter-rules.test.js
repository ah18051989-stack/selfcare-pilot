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

const dayIso = (offset = 0) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const specialtyId = (db, name) => Number(q.get(db, 'SELECT id FROM specialties WHERE name = ?', name).id);

const openVisit = (client, { memberId, serviceIds, specialty, date = dayIso(0), diagnosis = 'Follow-up' }) =>
  client.post('/visits', {
    member_id: String(memberId),
    visit_date: date,
    complaint: 'Complaint recorded by the encounter rules test', diagnosis_code: 'R51',
    diagnosis,
    plan: 'Plan recorded by the encounter rules test',
    specialty_id: specialty === undefined ? '' : String(specialty),
    service_ids: serviceIds.map(String),
  });

test('encounter rules: the specialty list is fixed and a doctor carries one specialty', async () => {
  const app = await boot();
  try {
    const list = q.all(app.db, 'SELECT * FROM specialties ORDER BY name');
    assert.ok(list.length >= 10, 'the fixed specialty list is seeded');
    assert.ok(list.some((s) => s.name === 'Orthopedics'));
    const ortho = q.get(app.db, "SELECT * FROM providers WHERE type = 'doctor' AND name LIKE 'Dr. Ahmed%'");
    assert.ok(ortho.specialty_id, 'the seeded doctor has a specialty id');
    assert.equal(q.get(app.db, 'SELECT name FROM specialties WHERE id = ?', ortho.specialty_id).name, 'Orthopedics');

    const doctor = new Client(app.base);
    await doctor.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const form = await doctor.get('/visits/new');
    assert.equal(form.status, 200);
    assert.ok(form.text.includes('A doctor account always runs encounters under its own specialty'), 'the doctor specialty is fixed in the form');
    assert.ok(!form.text.includes('name="specialty_id" required'), 'a doctor cannot pick another specialty');
  } finally { await app.close(); }
});

test('encounter rules: a hospital must choose the specialty and it is stored on the encounter', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const hospital = new Client(app.base);
    await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);

    const missing = await openVisit(hospital, { memberId: member.id, serviceIds: [consult.id] });
    assert.equal(missing.status, 400, 'a hospital encounter without a specialty is rejected');
    assert.ok(missing.text.includes('Choose the specialty'), 'the message asks for the specialty');

    const made = await openVisit(hospital, {
      memberId: member.id, serviceIds: [consult.id], specialty: specialtyId(app.db, 'Internal Medicine'),
    });
    assert.equal(made.status, 303);
    const visit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(q.get(app.db, 'SELECT name FROM specialties WHERE id = ?', visit.specialty_id).name, 'Internal Medicine');
    assert.equal(visit.coverage, 'chargeable', 'the first encounter is chargeable');
  } finally { await app.close(); }
});

test('encounter rules: every service on an encounter is approved automatically with the encounter as the source', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'"); // requires a pre-approval
    const hospital = new Client(app.base);
    await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);
    const made = await openVisit(hospital, {
      memberId: member.id, serviceIds: [service.id], specialty: specialtyId(app.db, 'Radiology'),
    });
    assert.equal(made.status, 303);

    const row = q.get(app.db, 'SELECT * FROM approval_requests ORDER BY id DESC LIMIT 1');
    assert.equal(row.status, 'approved', 'the encounter approves the service itself');
    assert.ok(row.decision_reason.includes('encounter VIS-'), row.decision_reason);
    assert.ok(row.decision_reason.includes('issued by'), 'the reason names who issued it');
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', row.id);
    assert.ok(claim, 'a claim was created automatically');
    const audit = q.get(app.db, "SELECT * FROM audit_events WHERE action = 'encounter.auto_approved' ORDER BY id DESC LIMIT 1");
    assert.ok(audit, 'the automatic approval is in the audit log');
  } finally { await app.close(); }
});

test('encounter rules: the same doctor within 7 days is a free follow-up, and the consultation is not chargeable', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const doctor = new Client(app.base);
    await doctor.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);

    const first = await openVisit(doctor, { memberId: member.id, serviceIds: [consult.id], date: dayIso(-3) });
    assert.equal(first.status, 303, `first=${first.status} ${first.text.slice(0, 160)}`);
    const firstVisit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(firstVisit.coverage, 'chargeable');

    const second = await openVisit(doctor, { memberId: member.id, serviceIds: [consult.id], date: dayIso(0) });
    assert.equal(second.status, 303);
    const secondVisit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(secondVisit.coverage, 'free_follow_up');
    assert.equal(Number(secondVisit.follow_up_of_visit_id), Number(firstVisit.id));

    const request = q.get(app.db, 'SELECT * FROM approval_requests WHERE visit_id = ?', secondVisit.id);
    assert.equal(request.coverage, 'free_follow_up');
    assert.equal(Number(request.estimated_amount_piasters), 0, 'the free follow-up consultation carries no amount');
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', request.id);
    assert.equal(claim.coverage, 'free_follow_up');

    const page = await doctor.get(`/visits/${secondVisit.id}`);
    assert.ok(page.text.includes('Free follow-up'), 'the encounter page shows the coverage decision');
    assert.ok(page.text.includes('Free follow-up consultation'), 'the page explains the free follow-up');
  } finally { await app.close(); }
});

test('encounter rules: the same specialty in the same hospital within 7 days is free, another specialty is chargeable', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const hospital = new Client(app.base);
    await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);

    const first = await openVisit(hospital, {
      memberId: member.id, serviceIds: [consult.id], specialty: specialtyId(app.db, 'Internal Medicine'), date: dayIso(-2),
    });
    assert.equal(first.status, 303);

    const sameSpecialty = await openVisit(hospital, {
      memberId: member.id, serviceIds: [consult.id], specialty: specialtyId(app.db, 'Internal Medicine'), date: dayIso(0),
    });
    assert.equal(sameSpecialty.status, 303);
    const freeVisit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(freeVisit.coverage, 'free_follow_up', 'same specialty in the same hospital is a free follow-up');

    const otherSpecialty = await openVisit(hospital, {
      memberId: member.id, serviceIds: [consult.id], specialty: specialtyId(app.db, 'Cardiology'), date: dayIso(0),
    });
    assert.equal(otherSpecialty.status, 303);
    const paidVisit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(paidVisit.coverage, 'chargeable', 'a different specialty is chargeable even on the same day');
    const paidRequest = q.get(app.db, 'SELECT * FROM approval_requests WHERE visit_id = ?', paidVisit.id);
    assert.ok(Number(paidRequest.estimated_amount_piasters) > 0, 'the chargeable consultation keeps its price');
  } finally { await app.close(); }
});

test('encounter rules: a different doctor is chargeable even on the same day', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const ortho = new Client(app.base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    const internal = new Client(app.base);
    await internal.login('doctor.internal@demo.local', PROVIDER_PASSWORD);

    const first = await openVisit(ortho, { memberId: member.id, serviceIds: [consult.id], date: dayIso(0) });
    assert.equal(first.status, 303);
    const second = await openVisit(internal, { memberId: member.id, serviceIds: [consult.id], date: dayIso(0) });
    assert.equal(second.status, 303, `second=${second.status} ${second.text.slice(0, 160)}`);
    const visit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    assert.equal(visit.coverage, 'chargeable', 'another doctor is a chargeable encounter');
  } finally { await app.close(); }
});

test('encounter rules: the coverage decision shows on the claim page too', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const doctor = new Client(app.base);
    await doctor.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    await openVisit(doctor, { memberId: member.id, serviceIds: [consult.id], date: dayIso(-1) });
    await openVisit(doctor, { memberId: member.id, serviceIds: [consult.id], date: dayIso(0) });

    const visit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    const request = q.get(app.db, 'SELECT * FROM approval_requests WHERE visit_id = ?', visit.id);
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE approval_request_id = ?', request.id);

    const claims = new Client(app.base);
    await claims.login('claims@demo.local');
    const page = await claims.get(`/claims/${claim.id}`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Free follow-up'), 'the claim page shows the coverage decision');
  } finally { await app.close(); }
});

test('encounter rules: a service bound to another diagnosis goes to review, and the reason reads in Arabic on the encounter', async () => {
  const app = await boot();
  try {
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    q.run(app.db, "UPDATE services SET approval_mode = 'auto_approve' WHERE id = ?", service.id);
    q.run(app.db, "INSERT INTO service_diagnoses (service_id, code, mode) VALUES (?, 'M54.5', 'allow')", service.id);

    // الواجهة عربي للمستخدم ده، والسجل بيفضل إنجليزي
    q.run(app.db, "UPDATE users SET locale = 'ar' WHERE email = 'hospital@demo.local'");
    const hospital = new Client(app.base);
    await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);
    const made = await openVisit(hospital, {
      memberId: member.id, serviceIds: [service.id], specialty: specialtyId(app.db, 'Internal Medicine'),
    });
    assert.equal(made.status, 303);

    const visit = q.get(app.db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
    const request = q.get(app.db, 'SELECT * FROM approval_requests WHERE visit_id = ? ORDER BY id DESC LIMIT 1', visit.id);
    assert.equal(request.status, 'pending', 'a diagnosis mismatch is sent for review, not refused');
    assert.match(String(request.decision_reason), /M54\.5/, 'the stored record keeps the English reason');
    assert.equal(request.decision_reason_key, 'reason.diagnosis_mismatch', 'the stored key drives the localized text');

    const page = await hospital.get('/visits/' + visit.id);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('الخدمة مربوطة بتشخيص M54.5'), 'the encounter page shows the Arabic reason');
    assert.ok(page.text.includes('محتاجة مراجعة'), 'the Arabic reason explains why it was not approved automatically');
    assert.ok(page.text.includes('تحت المراجعة'), 'the status badge reads in Arabic too');
    assert.ok(!page.text.includes('needs a review'), 'no English reason text is left in the Arabic UI');
  } finally { await app.close(); }
});
