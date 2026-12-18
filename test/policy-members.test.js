// إنشاء مشترك جديد على وثيقة بباسورد افتراضي Member@2026، وربط مشترك موجود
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
  await seed(db, { password: PASSWORD, providerPassword: 'Provider@2026' });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { db, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }

  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) {
      body = new URLSearchParams({ ...form, _csrf: this.csrf }).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.cookies.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') };
  }

  async login(email, password = PASSWORD) {
    await this.raw('/login');
    await this.raw('/login', { method: 'POST', form: { email, password } });
    return this;
  }
}

test('الوثيقة: إنشاء مشترك جديد بباسورد Member@2026، وربط مشترك موجود', async () => {
  const app = await boot();
  try {
    const policy = q.get(app.db, 'SELECT * FROM policies ORDER BY id LIMIT 1');
    assert.ok(policy);
    const admin = await new Client(app.base).login('admin@demo.local');

    // إنشاء مشترك جديد (نقرأ صفحة الوثيقة الأول عشان توكن الفورم)
    await admin.raw(`/admin/policies/${policy.id}`);
    const created = await admin.raw(`/admin/policies/${policy.id}/members/new`, {
      method: 'POST',
      form: { full_name: 'سارة محمد', email: 'sara.test@demo.local', employee_no: 'EMP-9001', gender: 'female' },
    });
    assert.equal(created.status, 303, 'the member must be created');
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'sara.test@demo.local'");
    assert.ok(member, 'the member row must exist');
    assert.equal(member.role, 'member');
    assert.equal(member.policy_id, policy.id);
    assert.equal(member.gender, 'female');
    assert.ok(member.password_hash && member.password_hash.startsWith('$2'));

    // يقدر يدخل بالباسورد الافتراضي ويشوف بوابته
    const memberClient = await new Client(app.base).login('sara.test@demo.local', 'Member@2026');
    const portal = await memberClient.raw('/');
    assert.ok(portal.status === 200 || portal.status === 302);
    const home = await memberClient.raw('/member/requests');
    assert.ok(home.status === 200, 'the new member opens the member area');

    // ربط مشترك موجود بوثيقة تانية
    const otherPolicy = q.get(app.db, 'SELECT * FROM policies WHERE id <> ? ORDER BY id LIMIT 1', policy.id);
    if (otherPolicy) {
      await admin.raw(`/admin/policies/${otherPolicy.id}`);
      const linked = await admin.raw(`/admin/policies/${otherPolicy.id}/members`, {
        method: 'POST', form: { member_id: String(member.id), gender: 'female' },
      });
      assert.equal(linked.status, 303);
      assert.equal(q.get(app.db, 'SELECT policy_id FROM users WHERE id = ?', member.id).policy_id, otherPolicy.id);
    }
  } finally { await app.close(); }
});
