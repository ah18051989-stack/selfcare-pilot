// فحص شامل: كل شاشة أساسية لازم تكون ظاهرة في القائمة الجانبية وبتفتح لكل دور مسموح له
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: PROVIDER_PASSWORD });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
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

  // بيقرأ صفحة مع تتبع التحويل (عشان الرئيسية بتحوّل لصفحة الدور)
  async follow(path) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(this.base + path, { headers, redirect: 'follow' });
    return { status: res.status, text: await res.text() };
  }

  async login(email, password = PASSWORD) {
    await this.raw('/login');
    await this.raw('/login', { method: 'POST', form: { email, password } });
    return this;
  }
}

// شاشات بتتفتح من جوه شاشة تانية (مش لازم تكون في القائمة) لكن لازم تفتح
const EXTRA_OPEN = {
  'admin@demo.local': ['/catalog'],
  // المساعد موجود في قائمة الحساب مش في مجموعة الإدارة، وبيتأكد إنه بيفتح
  'ahmed@demo.local': ['/catalog', '/assistant'],
};

// كل شاشة أساسية مع الدور اللي لازم يشوفها
const SCREENS = [
  ['admin@demo.local', PASSWORD, ['/claims', '/settlement', '/approvals', '/preauth', '/visits', '/documents',
    '/payments', '/admin', '/admin/providers', '/admin/prices', '/admin/services', '/admin/users',
    '/admin/policies', '/reports/diagnoses', '/admin/audit']],
  ['ahmed@demo.local', PASSWORD, ['/claims', '/settlement', '/approvals', '/preauth', '/visits', '/documents',
    '/payments', '/admin', '/admin/providers', '/admin/prices', '/admin/services', '/admin/users',
    '/admin/policies', '/reports/diagnoses', '/admin/audit', '/dispense', '/drugs']],
  ['claims@demo.local', PASSWORD, ['/claims', '/settlement', '/payments', '/visits', '/documents']],
  ['approvals@demo.local', PASSWORD, ['/approvals', '/preauth', '/visits', '/documents']],
  ['member@demo.local', PASSWORD, ['/member/claims', '/preauth', '/visits', '/documents', '/assistant']],
  ['hospital@demo.local', PROVIDER_PASSWORD, ['/portal', '/settlement', '/visits', '/portal/claims', '/portal/prices']],
];

for (const [email, password, paths] of SCREENS) {
  test(`الشاشات الأساسية ظاهرة ومفتوحة لـ ${email}`, async () => {
    const app = await boot();
    try {
      const client = await new Client(app.base).login(email, password);
      const home = await client.follow('/');
      const sidebar = home.text;
      const missing = [];
      const broken = [];
      for (const path of [...paths, ...(EXTRA_OPEN[email] || [])]) {
        if (paths.includes(path) && !sidebar.includes(`href="${path}"`)) missing.push(path);
        const res = await client.raw(path);
        if (res.status !== 200) broken.push(`${path} -> ${res.status}`);
      }
      assert.deepEqual(missing, [], `روابط ناقصة من القائمة الجانبية: ${missing.join(', ')}`);
      assert.deepEqual(broken, [], `شاشات مش بتفتح: ${broken.join(', ')}`);
    } finally { await app.close(); }
  });
}
