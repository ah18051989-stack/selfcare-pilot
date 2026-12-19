// المساعد الشخصي لكل حساب + التواصل بين المساعدين: رسالة من حساب توصل لمساعد الحساب التاني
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

test('every account has its own assistant and can message another account assistant', async () => {
  const app = await boot();
  try {
    const member = new Client(app.base);
    await member.login('member@demo.local');
    const page = await member.get('/assistant');
    assert.equal(page.status, 200, 'the member opens their assistant');
    assert.ok(page.text.includes('peer_user_id'), 'the member can pick another account to message');

    // مساعد شخصي خاص بكل حساب
    const selfThreads = q.all(app.db, "SELECT owner_user_id FROM assistant_threads WHERE kind = 'self'");
    assert.ok(selfThreads.length >= 1, 'a self thread exists for the member');

    // المشترك يبعت رسالة لمساعد المستشفى
    const hospital = q.get(app.db, "SELECT * FROM users WHERE email = 'hospital@demo.local'");
    const sent = await member.post('/assistant/message', {
      body: 'Do you have an appointment for an MRI next week?', peer_user_id: String(hospital.id),
    });
    assert.ok([302, 303].includes(sent.status), `message sent (${sent.status})`);

    const toHospital = q.all(app.db, `SELECT m.* FROM assistant_messages m
      JOIN assistant_threads t ON t.id = m.thread_id
      WHERE t.owner_user_id = ? AND t.kind = 'peer' AND m.author = 'peer'`, hospital.id);
    assert.equal(toHospital.length, 1, 'the message landed in the other account assistant thread');
    assert.ok(toHospital[0].body.includes('MRI'), 'with its content');

    // الحساب التاني يشوفها في مساعده
    const hosp = new Client(app.base);
    await hosp.login('hospital@demo.local', 'Provider@2026');
    const hospPage = await hosp.get('/assistant');
    assert.equal(hospPage.status, 200);
    assert.ok(hospPage.text.includes('MRI'), 'the other assistant shows the incoming message');
  } finally {
    await app.close();
  }
});
