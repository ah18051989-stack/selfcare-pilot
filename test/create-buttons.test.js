// اختبار أزرار الإنشاء لكل دور: الأدمن لازم يقدر يفتح كل شاشة إنشاء ويُنشئ فعلاً،
// ومقدم الخدمة يقدر على شاشاته، والمشترك مايشوفش أزرار الإنشاء الإدارية.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';
const ADMIN = 'admin@demo.local';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: PROVIDER_PASSWORD });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }

  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) {
      body = new URLSearchParams(form).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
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

  actAs(id) { this.cookies.set('sc_act_as', String(id)); }
}

const dayIso = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

test('create buttons per role: the admin can open every create screen and actually create', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login(ADMIN);

    // 1) كشف جديد — الشاشة بتفتح وبها اختيار مقدم الخدمة
    const newVisit = await admin.get('/visits/new');
    assert.equal(newVisit.status, 200, 'admin opens the new encounter screen');
    assert.match(newVisit.text, /name="provider"/, "the admin gets the provider picker");

    // من غير مقدم خدمة: رسالة واضحة مش 500
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const service = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const doctor = q.get(app.db, "SELECT * FROM providers WHERE type = 'doctor' AND active = 1 LIMIT 1");
    const bare = await admin.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(), complaint: 'Admin create button test',
      diagnosis_code: 'R51', diagnosis: 'Headache', plan: 'Rest', service_ids: String(service.id),
    });
    assert.equal(bare.status, 400, 'no provider chosen is a 400, not a crash');
    assert.match(bare.text, /Choose the provider this encounter belongs to/i);

    // بنيابة عن مقدم خدمة: الكشف بيتعمل فعلاً
    const created = await admin.post('/visits', {
      provider_id: String(doctor.id),
      member_id: String(member.id), visit_date: dayIso(), complaint: 'Admin create button test',
      diagnosis_code: 'R51', diagnosis: 'Headache', plan: 'Rest', service_ids: String(service.id),
    });
    assert.ok([302, 303].includes(created.status), `the admin creates an encounter for the chosen provider (got ${created.status})`);
    const visitId = Number(String(created.location).split('/').pop());
    const visitRow = q.get(app.db, 'SELECT * FROM visits WHERE id = ?', visitId);
    assert.equal(Number(visitRow.provider_id), Number(doctor.id), 'the encounter belongs to the chosen provider');
    const detail = await admin.get(`/visits/${visitId}`);
    assert.equal(detail.status, 200, 'the admin opens the encounter it created');

    // 2) باقي شاشات الإنشاء اللي الأدمن مسموح له بها
    const screens = [
      ['/preauth', /name="member_id"/],
      ['/claims', /claims/i],
      ['/settlement', /settlement|batch/i],
      ['/documents', /documents/i],
    ];
    for (const [path, re] of screens) {
      const res = await admin.get(path);
      assert.equal(res.status, 200, `admin opens ${path}`);
      assert.match(res.text, re, `${path} renders its content`);
    }

    // 3) شاشات مقدم الخدمة عن طريق "الاختبار كمقدم خدمة"
    const portal = await admin.get('/portal');
    assert.ok([302, 403].includes(portal.status) || portal.status === 200, 'portal does not crash for an admin without a provider');
    admin.actAs(doctor.id);
    const portalAs = await admin.get('/portal');
    assert.equal(portalAs.status, 200, 'acting as a provider opens the provider portal');
    assert.match(portalAs.text, /Acting as provider/i, 'the acting banner is visible');
    const portalNew = await admin.get('/portal/requests/new');
    assert.equal(portalNew.status, 200, 'acting as a provider opens the new approval request screen');

    // الصيدلية بنيابة عن صيدلية
    const pharmacy = q.get(app.db, "SELECT * FROM providers WHERE type = 'pharmacy' AND active = 1 LIMIT 1");
    if (pharmacy) {
      admin.actAs(pharmacy.id);
      const disp = await admin.get('/dispense/new');
      assert.equal(disp.status, 200, 'acting as a pharmacy opens the new dispensing screen');
    }

    // 4) المشترك مايشوفش شاشات الإنشاء الإدارية
    const memberClient = new Client(app.base);
    await memberClient.login('member@demo.local');
    for (const path of ['/visits/new', '/dispense/new']) {
      const res = await memberClient.get(path);
      assert.ok([302, 403].includes(res.status), `a member is refused ${path} (got ${res.status})`);
    }
  } finally {
    await app.close();
  }
});
