// صفحات الطباعة: الكشف، الموافقة المسبقة، طلب الموافقة — صفحة نضيفة بزرار طباعة
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { getIcd10, loadIcd10 } from '../src/db/icd10.js';

const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: PROVIDER_PASSWORD });
  if (!getIcd10(db, 'I10')) loadIcd10(db);
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { db, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }
  cookieHeader() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = this.cookieHeader();
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      this.cookies.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') };
  }
  async get(path) { return this.raw(path); }
  async post(path, form = {}) { if (!this.csrf) await this.get('/'); return this.raw(path, { method: 'POST', form: { _csrf: this.csrf, ...form } }); }
  async login(email, password = PASSWORD) { await this.get('/login'); return this.post('/login', { email, password }); }
}

const dayIso = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

test('the encounter print page is a clean sheet with a print button and the diagnosis', async () => {
  const { db, base, close } = await boot();
  try {
    const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const ortho = new Client(base);
    await ortho.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
    await ortho.get('/visits/new');
    const made = await ortho.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(0),
      complaint: 'ألم ركبة', diagnosis: 'خشونة', diagnosis_code: 'M17.9', plan: 'أشعة',
    });
    assert.equal(made.status, 303, made.text.slice(0, 200));
    const visit = q.get(db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');

    const page = await ortho.get(`/visits/${visit.id}/print`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('print-page'), 'the print layout is used');
    assert.ok(page.text.includes('window.print()'), 'a print button is on the page');
    assert.ok(page.text.includes('M17.9'), 'the diagnosis is printed');
    assert.ok(page.text.includes(visit.visit_no), 'the encounter number is printed');
    assert.ok(!page.text.includes('topbar'), 'no navigation bar on the printed page');
  } finally { await close(); }
});

test('pre-approval and request print pages open for the approvals desk', async () => {
  const { db, base, close } = await boot();
  try {
    const approvals = new Client(base);
    await approvals.login('approvals@demo.local');
    await approvals.get('/preauth');
    const auth = q.get(db, 'SELECT * FROM pre_authorizations ORDER BY id DESC LIMIT 1');
    if (auth) {
      const page = await approvals.get(`/preauth/${auth.id}/print`);
      assert.equal(page.status, 200);
      assert.ok(page.text.includes(auth.auth_no));
      assert.ok(page.text.includes('window.print()'));
    }
    const request = q.get(db, "SELECT * FROM approval_requests WHERE status = 'pending' ORDER BY id DESC LIMIT 1");
    const page = await approvals.get(`/approvals/${request.id}/print`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes(request.request_no));
    assert.ok(page.text.includes('print-page'));
  } finally { await close(); }
});
