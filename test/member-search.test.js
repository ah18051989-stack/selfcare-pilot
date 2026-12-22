// البحث عن العضو في فورم الكشف الجديد: بحث على السيرفر بالرقم الوظيفي أو الاسم،
// بيغطي كل الأعضاء المشمولين بوثيقة سارية (مش قائمة محمّلة)، وكل نتيجة بتظهر بالكود والاسم والشركة.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: PROVIDER_PASSWORD });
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
  json(path) { return this.raw(path).then((r) => JSON.parse(r.text)); }
}

test('the doctor finds a member by exact card number only, server-side, with company', async () => {
  const app = await boot();
  try {
    // 3 أعضاء إضافيين على نفس الوثيقة + واحد على وثيقة تانية + واحد مالوش وثيقة
    const policy = q.get(app.db, 'SELECT * FROM policies ORDER BY id LIMIT 1');
    const hash = q.get(app.db, "SELECT password_hash FROM users WHERE email = 'member@demo.local'").password_hash;
    const extra = [
      ['nile.one@demo.local', 'Kareem Adel', 'NILE-2011', policy.id],
      ['nile.two@demo.local', 'Salma Hussein', 'NILE-2012', policy.id],
      ['nile.three@demo.local', 'Tarek Nabil', 'NILE-2013', policy.id],
    ];
    for (const [mail, name, emp, pol] of extra) {
      q.run(app.db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, policy_id)
                     VALUES (?,?,?, 'member', ?, ?)`, mail, hash, name, emp, pol);
    }
    q.run(app.db, `INSERT INTO users (email, password_hash, full_name, role, employee_no)
                   VALUES (?,?,?, 'member', ?)`, 'uninsured@demo.local', hash, 'Bassem No Policy', 'FREE-1');

    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);

    // البحث بالرقم الوظيفي
    const byCode = await doc.json('/visits/members?q=NILE-2012');
    assert.equal(byCode.members.length, 1, 'one match by employee number');
    assert.equal(byCode.members[0].full_name, 'Salma Hussein');
    assert.equal(byCode.members[0].employee_no, 'NILE-2012');
    assert.equal(byCode.members[0].company_name, 'Nile Industries', 'the company comes back with the result');

    // جزء من الرقم مابيرجعش حاجة كمان
    const byCodePart = await doc.json('/visits/members?q=2013');
    assert.equal(byCodePart.members.length, 0, 'partial card numbers return nothing');

    // البحث بالاسم ممنوع: لازم رقم الكارنية بالظبط
    const byName = await doc.json('/visits/members?q=' + encodeURIComponent('kareem'));
    assert.equal(byName.members.length, 0, 'name search returns nothing — card number only');

    // رقم الكارنية بالكامل بيرجع المشترك حتى لو ماله تعامل سابق مع الطبيب
    const one = await doc.json('/visits/members?q=NILE-2011');
    assert.equal(one.members.length, 1, 'the exact card number returns the member');
    assert.equal(one.members[0].employee_no, 'NILE-2011');

    // العضو اللي مالوش وثيقة مش في النطاق
    const uninsured = await doc.json('/visits/members?q=FREE-1');
    assert.equal(uninsured.members.length, 0, 'a member without a policy is not in scope');

    // حرف واحد مش كفاية
    const tooShort = await doc.json('/visits/members?q=N');
    assert.equal(tooShort.members.length, 0);

    // كود بصيغة EMP-1001 برضه بيتلاقى (الصيغتين في الديمو)
    const empCode = await doc.json('/visits/members?q=EMP-1001');
    assert.equal(empCode.members.length, 1, 'EMP-1001 style codes are found too');
    assert.equal(empCode.members[0].full_name, 'Mona Ibrahim');

    // الأدمن شغّال نيابة عن مقدم خدمة: البحث لازم يمشي بمقدم الخدمة اللي في الصفحة
    const admin = new Client(app.base);
    await admin.login('ahmed@demo.local', PASSWORD);
    const doctorProvider = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'Dr. Ahmed%' LIMIT 1");
    const adminNoProvider = await admin.json('/visits/members?q=NILE-2011');
    assert.equal(adminNoProvider.scope, 'admin', 'the admin searches the full member scope');
    assert.equal(adminNoProvider.members.length, 1, 'the admin gets results even before picking a provider');
    assert.equal(adminNoProvider.members[0].employee_no, 'NILE-2011');
    const adminForm = await admin.get('/visits/new?provider=' + doctorProvider.id);
    assert.equal(adminForm.status, 200);
    assert.ok(adminForm.text.includes('data-provider="' + doctorProvider.id + '"'), 'the page carries the chosen provider into the search');
    const adminSearch = await admin.json('/visits/members?q=NILE-2011&provider=' + doctorProvider.id);
    assert.equal(adminSearch.members.length, 1, 'the admin acting as a provider finds members');
    assert.equal(adminSearch.members[0].employee_no, 'NILE-2011');

    // الفورم نفسه مبقى فيه قائمة محمّلة — بحث بس
    const form = await doc.get('/visits/new');
    assert.equal(form.status, 200);
    assert.ok(form.text.includes('data-member-search'), 'the picker is a search box');
    assert.ok(form.text.includes('/visits/members'), 'the box searches the server');
    assert.ok(!form.text.includes('NILE-2011'), 'the full member list is not preloaded into the page');
  } finally {
    await app.close();
  }
});
