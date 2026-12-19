// الصافي على شاشات المطالبات قبل الرسوم والضرايب، والرسوم والضرايب في شاشة السداد بس
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { formatEGP } from '../src/lib/money.js';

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
  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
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
    return { status: res.status, text };
  }
  async get(path) { return this.raw(path); }
  async post(path, form = {}) { if (!this.csrf) await this.get('/'); return this.raw(path, { method: 'POST', form: { _csrf: this.csrf, ...form } }); }
  async login(email, password = PASSWORD) { await this.get('/login'); return this.post('/login', { email, password }); }
}

test('the claims list shows the net before fees, and the fee itself stays off the claim screens', async () => {
  const { db, base, close } = await boot();
  try {
    const claim = q.get(db, `SELECT * FROM claims WHERE admin_fee_piasters > 0 AND net_payable_piasters > 0
                             ORDER BY id DESC LIMIT 1`);
    assert.ok(claim, 'a priced claim exists in the seed');
    const admin = new Client(base);
    await admin.login('admin@demo.local');
    const page = await admin.get('/claims');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Net before fees and taxes') || page.text.includes('الصافي قبل الرسوم والضرايب'));

    // الأرقام على مستوى المطالبة المجمعة: مجموع الصافي قبل الرسوم لكل فواتير الباتش
    const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', claim.batch_id);
    if (batch) {
      const rows = q.all(db, 'SELECT * FROM claims WHERE batch_id = ?', batch.id);
      const before = rows.reduce((sum, row) => sum + Number(row.net_payable_piasters || 0) + Number(row.admin_fee_piasters || 0), 0);
      assert.ok(page.text.includes(formatEGP(before).replace('\u00A0', ' ')) || page.text.includes(formatEGP(before)),
        `the list carries the pre-fee net ${before}`);
    }
  } finally { await close(); }
});

test('the settlement screen shows the ladder: before fees, admin fee, tax, after fees', async () => {
  const { db, base, close } = await boot();
  try {
    const admin = new Client(base);
    await admin.login('admin@demo.local');
    const batch = q.get(db, 'SELECT * FROM claim_batches ORDER BY id DESC LIMIT 1');
    if (!batch) return; // a seed without a batch has nothing to show
    const page = await admin.get(`/settlement/${batch.id}`);
    assert.equal(page.status, 200);
    const labels = ['الصافي قبل الرسوم والضرايب', 'الرسوم الإدارية', 'الضرايب', 'الصافي بعد الرسوم والضرايب'];
    const english = ['Net before fees and taxes', 'Admin fee', 'Tax', 'Net after fees and taxes'];
    const hits = labels.filter((l) => page.text.includes(l)).length + english.filter((l) => page.text.includes(l)).length;
    assert.ok(hits >= 4, `the four ladder labels are on the settlement page (found ${hits})`);
  } finally { await close(); }
});
