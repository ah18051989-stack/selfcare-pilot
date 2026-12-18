// صفحة الخطأ ماتوقعش المنصة: أي طلب وحش بيرجّع صفحة، والسيرفر يفضل شغال
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: 'Pilot@12345' });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('a request that fails before the layout locals are set still gets a page', async () => {
  const { base, close } = await boot();
  try {
    // a body the urlencoded parser refuses: the failure happens before the page locals exist
    const res = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=%E0%A4%A',
    });
    const text = await res.text();
    assert.ok([400, 401, 403, 413, 500].includes(res.status), `status was ${res.status}`);
    assert.ok(text.length > 50, 'the response is a page, not an empty body');
    // the process is still serving requests afterwards
    const after = await fetch(`${base}/healthz`);
    assert.equal(after.status, 200);
  } finally { await close(); }
});

test('a 404 renders the error view with its layout', async () => {
  const { base, close } = await boot();
  try {
    // sign in first: the admin-only page answers 404 through the normal error handler
    const cookies = new Map();
    const call = async (path, { method = 'GET', form } = {}) => {
      const headers = {};
      if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      let body;
      if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
      const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
      for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
        const [kv] = c.split(';'); const i = kv.indexOf('=');
        cookies.set(kv.slice(0, i), kv.slice(i + 1));
      }
      const text = await res.text();
      const m = text.match(/name="_csrf" value="([^"]+)"/);
      return { status: res.status, text, csrf: m ? m[1] : '' };
    };
    await call('/login');
    const page = await call('/login');
    await call('/login', { method: 'POST', form: { _csrf: page.csrf, email: 'admin@demo.local', password: 'Pilot@12345' } });
    const res = await call('/admin/policies/999999');
    assert.equal(res.status, 404);
    assert.match(res.text, /<html/i);
    assert.ok(res.text.includes('404'));
  } finally { await close(); }
});
