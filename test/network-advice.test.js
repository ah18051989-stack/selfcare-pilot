// اختبارات مساعد الشبكة: تدقيق القاموس الطبي، مقارنة الأسعار، والخدمات من غير سعر عند مقدم.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  dictionaryBrief, dictionaryText, serviceComparison, comparisonText,
  providerNetworkBrief, providerNetworkText, providerPosition, normalizeName,
} from '../src/lib/network-advice.js';

const PASSWORD = 'Pilot@12345';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD });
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
}

test('مساعد الشبكة: قاموس البذور سليم، وبيكشف كود مش مطابق واسم مكرر بعد ما يتضافوا', async () => {
  const app = await boot();
  try {
    const clean = dictionaryBrief(app.db);
    assert.equal(clean.issues.length, 0, 'قاموس البذور المفروض يبقى سليم');
    assert.equal(clean.advice.tone, 'ok');

    const now = new Date().toISOString();
    q.run(app.db, `INSERT INTO services (code, name, category, description, unit, requires_preapproval,
                   annual_limit_count, contract_price_piasters, patient_share_bps, patient_share_cap_piasters,
                   admin_fee_bps, active) VALUES (?,?,?,?,?,0,NULL,?,?,NULL,500,1)`,
    'LAB-XYZ', 'أشعة مقطعية تجريبية', 'أشعة', 'خدمة اختبار', 'فحص', 100000, 1000);
    q.run(app.db, `INSERT INTO services (code, name, category, description, unit, requires_preapproval,
                   annual_limit_count, contract_price_piasters, patient_share_bps, patient_share_cap_piasters,
                   admin_fee_bps, active) VALUES (?,?,?,?,?,0,NULL,?,?,NULL,500,1)`,
    'LAB-CBC-2', 'صورة دم كاملة (CBC)', 'تحاليل', 'مكررة بالغلط', 'تحليل', 15000, 1000);

    const brief = dictionaryBrief(app.db);
    assert.ok(brief.counts.codeMismatch >= 1, 'لازم يمسك الكود المش مطابق للتصنيف');
    assert.ok(brief.counts.duplicates >= 2, 'لازم يمسك الاسم المكرر');
    assert.ok(brief.issues.some((i) => i.type === 'code_mismatch' && i.message.includes('LAB')));
    assert.ok(brief.issues.some((i) => i.type === 'duplicate_name'));
    assert.ok(brief.issues.every((i) => i.source && i.message));
    const text = dictionaryText(brief);
    assert.ok(text.includes('[المصدر:'));
    assert.equal(normalizeName('صورة دم كاملة (CBC)'), normalizeName('صورة دم كاملة - CBC'));
  } finally { await app.close(); }
});

test('مساعد الشبكة: مقارنة الأسعار بتحسب الأقل والأعلى والفرق ومكان مقدم من المدى', async () => {
  const app = await boot();
  try {
    const cbc = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const brief = serviceComparison(app.db, cbc.id);
    assert.equal(brief.min.price, 14000, 'أرخص سعر لصورة الدم هو سعر المعمل');
    assert.equal(brief.min.provider.name, 'معمل النور للتحاليل');
    assert.equal(brief.max.price, 16000);
    assert.equal(brief.spread, 2000);
    assert.ok(brief.rows.some((r) => r.provider.name === 'صيدليات النيل — فرع المعادي' && r.source === 'contract'));
    assert.ok(brief.reasons.every((r) => r.source && r.text));

    const lab = q.get(app.db, "SELECT * FROM providers WHERE type = 'lab'");
    const pos = providerPosition(brief, lab.id);
    assert.equal(pos.cheaper, 0);
    assert.ok(pos.text.includes('أرخص سعر'));

    const text = comparisonText(brief, lab.id);
    assert.ok(text.includes('مكان مقدم الخدمة المختار'));
    assert.ok(text.includes('[المصدر:'));
  } finally { await app.close(); }
});

test('مساعد الشبكة: مراجعة أسعار مقدم بتفصل اللي ليه سعر خاص عن اللي بيتحسب بسعر التعاقد', async () => {
  const app = await boot();
  try {
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const hospitalBrief = providerNetworkBrief(app.db, hospital.id);
    assert.ok(hospitalBrief.comparisons.length >= 5, 'المستشفى عنده أسعار خاصة لمعظم الخدمات');
    assert.equal(hospitalBrief.gaps.length, 0);
    assert.ok(hospitalBrief.comparisons.every((c) => c.position.row.hasOwnPrice));

    const pharmacy = q.get(app.db, "SELECT * FROM providers WHERE type = 'pharmacy'");
    const pharmacyBrief = providerNetworkBrief(app.db, pharmacy.id);
    assert.ok(pharmacyBrief.gaps.length >= 5, 'الصيدلية مالهاش أسعار خاصة');
    assert.ok(pharmacyBrief.gaps.every((g) => g.min && g.min.provider));
    assert.ok(pharmacyBrief.reasons.some((r) => r.text.includes('من غير سعر خاص')));
    assert.ok(providerNetworkText(pharmacyBrief).includes('[المصدر:'));
  } finally { await app.close(); }
});

test('مساعد الشبكة: الشاشات والمحادثة، والمشترك مايقدرش يعمل مقارنة أسعار', async () => {
  const app = await boot();
  try {
    const admin = new Client(app.base);
    await admin.login('admin@demo.local');

    const catalog = await admin.get('/catalog');
    assert.equal(catalog.status, 200);
    assert.ok(catalog.text.includes('مساعد الشبكة — القاموس الطبي'));

    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const prices = await admin.get(`/admin/prices?provider=${hospital.id}`);
    assert.equal(prices.status, 200);
    assert.ok(prices.text.includes('مساعد الشبكة — مقارنة الأسعار'));
    assert.ok(prices.text.includes('المصدر:'));

    const assistant = await admin.get('/assistant');
    assert.ok(assistant.text.includes('تدقيق القاموس الطبي'));
    assert.ok(assistant.text.includes('مقارنة أسعار خدمة'));
    assert.ok(assistant.text.includes('مراجعة أسعار مقدم خدمة'));

    const dict = await admin.post('/assistant/actions/dictionary-advise', {});
    assert.equal(dict.status, 303);
    assert.ok((await admin.get(dict.location)).text.includes('القاموس'));

    const cbc = q.get(app.db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
    const cmp = await admin.post('/assistant/actions/price-compare', { service_id: String(cbc.id) });
    assert.equal(cmp.status, 303);
    assert.ok((await admin.get(cmp.location)).text.includes('أقل سعر'));

    const prov = await admin.post('/assistant/actions/provider-network', { provider_id: String(hospital.id) });
    assert.equal(prov.status, 303);

    const asked = await admin.post('/assistant/message', { body: 'قارن لي RAD-MRI' });
    assert.equal(asked.status, 303);
    assert.ok((await admin.get(asked.location)).text.includes('أعلى سعر'));

    const member = new Client(app.base);
    await member.login('member@demo.local');
    assert.equal((await member.post('/assistant/actions/price-compare', { service_id: String(cbc.id) })).status, 403);
    assert.equal((await member.post('/assistant/actions/provider-network', { provider_id: String(hospital.id) })).status, 403);
  } finally { await app.close(); }
});
