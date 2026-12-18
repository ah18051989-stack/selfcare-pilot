// صفحة الدخول: عربي افتراضي، وزرار AR/EN يخزّن الاختيار في كوكي، ورسائل الدخول بلغة الواجهة
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db/index.js';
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

const get = (base, path, cookie) => fetch(base + path, {
  headers: cookie ? { cookie } : {}, redirect: 'manual',
});

test('the login page is Arabic by default and offers an AR/EN switch', async () => {
  const { base, close } = await boot();
  try {
    const res = await get(base, '/login');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /<html lang="ar" dir="rtl">/);
    assert.match(html, /href="\/lang\/ar\?next=\/login"/);
    assert.match(html, /href="\/lang\/en\?next=\/login"/);
    assert.match(html, /البريد الإلكتروني/);
  } finally { await close(); }
});

test('the language cookie switches the login page and is kept for a year', async () => {
  const { base, close } = await boot();
  try {
    const pick = await get(base, '/lang/en?next=/login');
    assert.equal(pick.status, 302);
    assert.equal(pick.headers.get('location'), '/login');
    assert.match(pick.headers.get('set-cookie'), /lang=en/);
    assert.match(pick.headers.get('set-cookie'), /Max-Age=31536000/);

    const en = await (await get(base, '/login', 'lang=en')).text();
    assert.match(en, /<html lang="en" dir="ltr">/);
    assert.match(en, /Email/);
  } finally { await close(); }
});

test('login errors are Arabic when the page is Arabic', async () => {
  const { base, close } = await boot();
  try {
    const res = await fetch(base + '/login', {
      method: 'POST',
      headers: { cookie: 'lang=ar', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'member@demo.local', password: 'wrong-password' }).toString(),
      redirect: 'manual',
    });
    assert.equal(res.status, 401);
    assert.match(await res.text(), /البريد الإلكتروني أو كلمة المرور غير صحيحة/);
  } finally { await close(); }
});

test('a stopped account gets its own Arabic message, not "wrong password"', async () => {
  const { db, base, close } = await boot();
  try {
    const { q } = await import('../src/db/index.js');
    q.run(db, 'UPDATE users SET active = 0 WHERE email = ?', 'member@demo.local');
    const res = await fetch(base + '/login', {
      method: 'POST',
      headers: { cookie: 'lang=ar', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'member@demo.local', password: PASSWORD }).toString(),
      redirect: 'manual',
    });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /حسابك موقوف/);
  } finally { await close(); }
});
