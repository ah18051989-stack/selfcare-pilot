import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const PASSWORD = 'Pilot@12345';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { db, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }
  absorb(res) {
    for (const c of (res.headers.getSetCookie?.() || [])) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
      if (!v) this.cookies.delete(k); else this.cookies.set(k, v);
    }
  }
  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    this.absorb(res);
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  get(p) { return this.raw(p); }
  post(p, f = {}) { return this.raw(p, { method: 'POST', form: { _csrf: this.csrf, ...f } }); }
  async login(email, password = PASSWORD) {
    await this.get('/login');
    const res = await this.post('/login', { email, password });
    if (res.status === 302 && res.location) await this.get(res.location);
    return res;
  }
}

test('member portal: no payment details, only the approvals raised on the member', async () => {
  const app = await boot();
  try {
    q.run(app.db, "UPDATE users SET locale = 'ar' WHERE email = 'member@demo.local'");
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const page = await member.get('/member');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('طلباتي') || page.text.includes('الموافقات'), 'the member page still lists approvals');
    assert.ok(!page.text.includes('EGP'), 'no amount is shown on the member page');
    assert.ok(!page.text.includes('ج.م'), 'no amount is shown on the member page');

    const claims = await member.get('/member/claims');
    assert.equal(claims.status, 302, 'the claims page is closed on the member portal');
    assert.equal(claims.location, '/member');
    assert.ok(!claims.text.includes('EGP'));
  } finally { await app.close(); }
});

test('member portal: coverage limits need the policy holder permission, per member', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const blocked = await member.get('/member/limits');
    assert.equal(blocked.status, 403, 'without the permission the member cannot open the limits page');
    const dash = await member.get('/member');
    assert.ok(!dash.text.includes('href="/member/limits"'), 'the limits link is not in the member nav');

    // صاحب الوثيقة بيمنح الصلاحية
    const owner = new Client(app.base);
    await owner.login('policy@demo.local');
    const memberRow = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const granted = await owner.post(`/policy/members/${memberRow.id}/limits`, { allow: '1' });
    assert.equal(granted.status, 302);
    assert.equal(Number(q.get(app.db, 'SELECT show_coverage_limits FROM users WHERE id = ?', memberRow.id).show_coverage_limits), 1);

    const allowed = await member.get('/member/limits');
    assert.equal(allowed.status, 200, 'with the permission the member sees the limits page');
    const dash2 = await member.get('/member');
    assert.ok(dash2.text.includes('href="/member/limits"'), 'the limits link appears in the member nav');

    // صاحب وثيقة تانية مايقدرش يغيّر مشترك مش عنده
    const other = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const removed = await owner.post(`/policy/members/${other.id}/limits`, { allow: '0' });
    assert.equal(removed.status, 302);
    assert.equal(Number(q.get(app.db, 'SELECT show_coverage_limits FROM users WHERE id = ?', other.id).show_coverage_limits), 0);
    assert.equal((await member.get('/member/limits')).status, 403, 'the permission can be taken back');
  } finally { await app.close(); }
});
