// الشبكة والأسعار: صفحة تجمع الخدمة مع كل مقدم خدمة بيقدر يعملها وسعره الفعلي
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
  const app = createApp({ db, config: { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' } });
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
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie?.() || [])) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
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

test('network and pricing shows every provider that performs the service with its effective price', async () => {
  const app = await boot();
  try {
    const mri = q.get(app.db, "SELECT * FROM services WHERE code = 'RAD-MRI'");
    const scan = q.get(app.db, "SELECT * FROM providers WHERE type = 'scan' AND active = 1");

    // سعر خاص لمركز الأشعة أعلى من العقد
    q.run(app.db, `INSERT INTO price_list_items (provider_id, service_id, price_piasters, active, updated_at)
                   VALUES (?,?,?,1,?) ON CONFLICT(provider_id, service_id) DO UPDATE SET price_piasters = excluded.price_piasters`, scan.id, mri.id, 400000, '2026-12-19T00:00:00Z');

    const admin = new Client(app.base);
    await admin.login('ahmed@demo.local');
    const page = await admin.get(`/admin/network?service=${mri.id}`);
    assert.equal(page.status, 200, 'the page opens');
    assert.ok(page.text.includes(scan.name), 'the imaging centre is listed for an imaging service');
    assert.ok(page.text.includes('4,000.00') || page.text.includes('4000.00'), 'its own price is shown');
    assert.ok(!page.text.includes('Nile Pharmacies'), 'a pharmacy is not listed for imaging');

    // مقدم خدمة مالوش سعر خاص يظهر بسعر العقد
    const consult = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const page2 = await admin.get(`/admin/network?service=${consult.id}`);
    assert.equal(page2.status, 200);
    assert.ok(page2.text.includes('Dr. Ahmed Samir'), 'doctors appear for a consultation');
    assert.ok(!page2.text.includes('Al-Shorouk'), 'the imaging centre does not appear for a consultation');

    // مقدم الخدمة نفسه مايشوفش شاشة الشبكة (صلاحية الشبكة للإدارة)
    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', 'Provider@2026');
    const denied = await doc.get('/admin/network');
    assert.ok([403, 302].includes(denied.status), 'a provider cannot open the network screen');
  } finally {
    await app.close();
  }
});
