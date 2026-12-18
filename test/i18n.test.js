import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import en from '../src/i18n/en.js';
import ar from '../src/i18n/ar.js';
import { makeT, dirOf, normalizeLocale } from '../src/i18n/index.js';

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
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
      if (v) this.cookies.set(k, v); else this.cookies.delete(k);
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  get(p) { return this.raw(p); }
  async post(p, form = {}) { if (!this.csrf) await this.get('/login'); return this.raw(p, { method: 'POST', form: { _csrf: this.csrf, ...form } }); }
  async login(email, password = PASSWORD) {
    await this.get('/login');
    const res = await this.post('/login', { email, password });
    if (res.status === 302 && res.location) await this.get(res.location);
    return res;
  }
}

test('i18n: both languages carry exactly the same keys and nothing is left untranslated', () => {
  const enKeys = Object.keys(en).sort();
  const arKeys = Object.keys(ar).sort();
  assert.deepEqual(enKeys, arKeys, 'the two dictionaries have the same keys');
  const empty = enKeys.filter((k) => !String(en[k]).trim() || !String(ar[k]).trim());
  assert.deepEqual(empty, [], 'no empty translations');
  const same = enKeys.filter((k) => en[k] === ar[k] && /[A-Za-z]/.test(en[k])
    && !['common.english', 'common.arabic', 'login.note_ar', 'app.name'].includes(k));
  assert.deepEqual(same, [], 'no Arabic string is a copy of the English one');
});

test('i18n: t() falls back to English, substitutes parameters and knows the direction', () => {
  const t = makeT('ar');
  assert.equal(t('login.submit'), 'تسجيل الدخول');
  assert.equal(t('error.retry_in', { seconds: 6 }), 'إعادة المحاولة تلقائيًا بعد 6 ثانية…');
  assert.equal(t('does.not.exist'), 'does.not.exist', 'a missing key shows itself');
  assert.equal(dirOf('ar'), 'rtl');
  assert.equal(dirOf('en'), 'ltr');
  assert.equal(normalizeLocale('fr'), 'en', 'an unknown locale falls back to English');
  assert.equal(makeT('en')('nav.my_requests'), 'My Requests');
});

test('i18n: the interface really switches language for a signed-in account', async () => {
  const app = await boot();
  try {
    const c = new Client(app.base);
    await c.login('member@demo.local');
    const english = await c.get('/member');
    assert.ok(english.text.includes('dir="ltr"'), 'English is LTR');
    assert.ok(english.text.includes('My Requests'), 'English menu labels');

    const switched = await c.post('/settings/locale', { locale: 'ar', next: '/member' });
    assert.equal(switched.status, 303);
    const arabic = await c.get('/member');
    assert.ok(arabic.text.includes('dir="rtl"'), 'Arabic is RTL');
    assert.ok(arabic.text.includes('lang="ar"'), 'the page declares Arabic');
    assert.ok(arabic.text.includes('طلباتي'), 'the menu is translated');
    assert.ok(arabic.text.includes('تسجيل الخروج'), 'sign out is translated');
    assert.ok(!arabic.text.includes('My Requests'), 'no English menu labels are left');

    const row = q.get(app.db, "SELECT locale FROM users WHERE email = 'member@demo.local'");
    assert.equal(row.locale, 'ar', 'the choice is stored on the account');
  } finally { await app.close(); }
});

test('settings: the name, the password and the language are saved', async () => {
  const app = await boot();
  try {
    const c = new Client(app.base);
    await c.login('member@demo.local');

    const page = await c.get('/settings');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Account settings'));

    const name = await c.post('/settings/profile', { full_name: 'Mona Ibrahim Ali' });
    assert.equal(name.status, 303);
    assert.equal(q.get(app.db, "SELECT full_name FROM users WHERE email = 'member@demo.local'").full_name, 'Mona Ibrahim Ali');

    const wrong = await c.post('/settings/password', { current_password: 'nope', new_password: 'NewPass@2026', confirm_password: 'NewPass@2026' });
    assert.equal(wrong.status, 303);
    const stillOld = await new Client(app.base).login('member@demo.local', 'Pilot@12345');
    assert.equal(stillOld.status, 302, 'a wrong current password changes nothing');

    const changed = await c.post('/settings/password', { current_password: 'Pilot@12345', new_password: 'NewPass@2026', confirm_password: 'NewPass@2026' });
    assert.equal(changed.status, 303);
    const withNew = await new Client(app.base).login('member@demo.local', 'NewPass@2026');
    assert.equal(withNew.status, 302, 'the new password works');

    const lang = await c.post('/settings/language', { locale: 'ar' });
    assert.equal(lang.status, 303);
    assert.equal(q.get(app.db, "SELECT locale FROM users WHERE email = 'member@demo.local'").locale, 'ar');
  } finally { await app.close(); }
});
