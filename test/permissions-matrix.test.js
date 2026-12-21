// اختبار شبكة الأمان: أي حساب بصلاحية «عرض بس» على وحدة، كل مسار كتابة فيها لازم يرجّع 403.
// + اختبار توحيد حساب الفلوس بين مسار الأدوية ومسار المطالبات (نفس computeClaim).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { computeClaim } from '../src/lib/money.js';
import { lineShare } from '../src/lib/drugs.js';
import { dispenseDrugs } from '../src/lib/dispense.js';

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

// مستخدم بصلاحيات مخصصة (الافتراضي: عرض بس على وحدة واحدة)
function makeUser(db, { email, role, perms, providerId = null }) {
  const template = q.get(db, "SELECT password_hash FROM users WHERE email = 'member@demo.local'").password_hash;
  q.run(db, `INSERT INTO users (email, password_hash, full_name, role, provider_id, permissions, active, created_at)
             VALUES (?,?,?,?,?,?,1,?)`,
  email, template, `حساب ${email}`, role, providerId, JSON.stringify(perms), new Date().toISOString());
  return q.get(db, 'SELECT * FROM users WHERE email = ?', email);
}

test('صلاحيات: حساب «عرض بس» على أي وحدة مايقدرش ينفّذ أي مسار كتابة فيها', async () => {
  const app = await boot();
  try {
    const pending = q.get(app.db, "SELECT * FROM approval_requests WHERE status = 'pending' ORDER BY id LIMIT 1");
    const claim = q.get(app.db, "SELECT * FROM claims WHERE status = 'received' ORDER BY id LIMIT 1");
    const claimCalc = q.get(app.db, "SELECT * FROM claims WHERE status = 'calculated' ORDER BY id LIMIT 1");
    const doc = q.get(app.db, "SELECT * FROM documents WHERE status = 'received' ORDER BY id LIMIT 1");
    const auth = q.get(app.db, "SELECT * FROM pre_authorizations WHERE status = 'active' ORDER BY id LIMIT 1");
    const hospital = q.get(app.db, "SELECT * FROM providers WHERE type = 'hospital'");
    const pharmacy = q.get(app.db, "SELECT * FROM providers WHERE type = 'pharmacy'");
    const clinic = q.get(app.db, "SELECT * FROM providers WHERE type = 'clinic'");
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const svc = q.get(app.db, "SELECT * FROM services WHERE code = 'CONSULT-01'");

    const cases = [
      ['requests (edit)', 'approvals', { requests: 'view' }, `/approvals/${pending.id}/decide`, { action: 'approve', reason: '' }],
      ['requests (create) — مشترك', 'member', { requests: 'view' }, '/member/requests', {
        service_id: String(svc.id), provider_id: String(clinic.id), medical_recommendation: 'اختبار صلاحية', estimated_amount: '450',
      }],
      ['requests (create) — مقدم خدمة', 'provider', { requests: 'view' }, '/portal/requests', {
        member_id: String(member.id), service_id: String(svc.id), diagnosis: 'اختبار صلاحية', amount: '450',
      }],
      ['requests (create) — المساعد', 'member', { requests: 'view' }, '/assistant/actions/request', {
        service_id: String(svc.id), provider_id: String(clinic.id), recommendation: 'اختبار صلاحية', amount: '450',
      }],
      ['requests (create) — موعد', 'member', { requests: 'view' }, '/assistant/actions/appointment', {
        provider_id: String(clinic.id), date: '2027-01-01', time: '10:00',
      }],
      ['payments (create)', 'claims', { claims: 'view', payments: 'view' }, '/payments/batch', {
        provider_id: String(hospital.id), claim_ids: String(claimCalc.id), method: 'cash',
      }],
      ['claims (edit) — تسعير', 'claims', { claims: 'view' }, `/claims/${claim.id}/calculate`, {
        invoice_no: 'INV-P', invoice_amount: '500',
      }],
      ['claims (edit) — سداد', 'claims', { claims: 'view' }, `/claims/${claimCalc.id}/pay`, {
        mode: 'full', method: 'cash',
      }],
      ['documents (create)', 'member', { documents: 'view' }, '/documents', {
        entity_type: 'request', entity_id: String(pending.id), doc_type: 'other', title: 'محاولة',
      }],
      ['documents (edit)', 'approvals', { documents: 'view' }, `/documents/${doc.id}/status`, { status: 'accepted' }],
      ['preauth (create)', 'approvals', { preauth: 'view' }, '/preauth', {
        member_id: String(member.id), service_ids: String(svc.id), kind: 'standard',
        valid_from: '2027-01-01', valid_to: '2027-06-01', reason: 'اختبار صلاحية',
      }],
      ['preauth (edit)', 'approvals', { preauth: 'view' }, `/preauth/${auth.id}/cancel`, { reason: 'اختبار' }],
      ['pharmacy (create)', 'provider', { pharmacy: 'view' }, '/dispense', {
        member_code: 'EMP-1001', drug_ids: '1', dose_1: '1', times_1: '1', days_1: '1',
      }],
      ['visits (create)', 'provider', { visits: 'view' }, '/visits', {
        member_id: String(member.id), visit_date: '2027-01-01', diagnosis: 'اختبار',
      }],
      ['visits (create) — باتش', 'provider', { visits: 'view' }, '/batches', { claim_ids: String(claim.id) }],
      ['users (create)', 'claims', { users: 'view' }, '/admin/users', {
        full_name: 'مستخدم اختبار', email: 'x@demo.local', role: 'member', password: 'Passw0rd!23',
      }],
      ['network (create)', 'claims', { network: 'view' }, '/admin/providers', { name: 'جهة اختبار', type: 'lab' }],
      ['prices (create)', 'claims', { prices: 'view' }, '/admin/prices', {
        provider_id: String(hospital.id), service_id: String(svc.id), price: '100',
      }],
      ['catalog (create)', 'claims', { catalog: 'view' }, '/admin/services', {
        code: 'LAB-ZZ', name: 'خدمة اختبار', category: 'تحاليل', contract_price: '100', patient_share: '10', admin_fee: '5',
      }],
    ];

    let i = 0;
    for (const [label, role, perms, path, form] of cases) {
      i += 1;
      const providerId = role === 'provider' ? (label.includes('pharmacy') ? pharmacy.id : hospital.id) : null;
      makeUser(app.db, { email: `viewonly${i}@demo.local`, role, perms, providerId });
      const client = new Client(app.base);
      await client.login(`viewonly${i}@demo.local`);
      const res = await client.post(path, form);
  assert.equal(res.status, 403, `${label}: ${path} should be 403 for a view-only permission, got ${res.status}`);
    }

    // تأكيد إن الاختبار مش بيرفض كل حاجة: نفس الفعل بصلاحية edit بيعدي
    makeUser(app.db, { email: 'editor@demo.local', role: 'approvals', perms: { requests: 'edit' } });
    const editor = new Client(app.base);
    await editor.login('editor@demo.local');
    const okDecide = await editor.post(`/approvals/${pending.id}/decide`, { action: 'approve', reason: '' });
  assert.equal(okDecide.status, 303, 'an account with requests:edit must be able to decide');
  } finally { await app.close(); }
});

test('الفلوس: مسار الأدوية بيستخدم نفس معادلة المطالبات (computeClaim)', async () => {
  const app = await boot();
  try {
    const drugs = q.all(app.db, 'SELECT * FROM drugs ORDER BY id');
    assert.ok(drugs.length >= 5);
    // المصدر الوحيد للتحمّل: برنامج المشترك (فئة الأدوية) — مفيش تحمّل على الدواء نفسه
    const copayBps = 1000;
    for (const drug of drugs) {
      for (const packs of [1, 2, 3]) {
        const expected = computeClaim({
          invoicePiasters: Number(drug.public_price_piasters),
          contractPricePiasters: Number(drug.contract_price_piasters),
          patientShareBps: copayBps,
          patientShareCapPiasters: drug.patient_share_cap_piasters,
          adminFeeBps: 0,
        });
        const line = lineShare(drug, packs, copayBps);
  assert.equal(line.unitShare, expected.patientShare, `${drug.trade_name}: pack share`);
  assert.equal(line.share, expected.patientShare * packs, `${drug.trade_name}: share for ${packs} pack(s)`);
        assert.equal(line.unitNet * packs, Number(drug.contract_price_piasters) * packs - line.share,
          `${drug.trade_name}: صافي السطر = محتسب − تحمّل`);
      }
    }

    // صرف فعلي: صافي المطالبة = مجموع صافي السطور
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const pharmacy = q.get(app.db, "SELECT * FROM providers WHERE type = 'pharmacy'");
    const pharmacist = q.get(app.db, "SELECT * FROM users WHERE email = 'pharmacy@demo.local'");
    const pick = drugs.slice(3, 5);
    const result = dispenseDrugs(app.db, {
      member, pharmacyId: pharmacy.id, pharmacistId: pharmacist.id,
      lines: pick.map((drug) => ({ drug, dosePerIntake: 1, timesPerDay: 2, days: 30 })),
      preAuthId: null,
    });
    const claim = q.get(app.db, 'SELECT * FROM claims WHERE id = ?', result.claimId);
    const items = q.all(app.db, 'SELECT * FROM dispense_items WHERE dispense_id = ?', result.id);
    const sumNet = items.reduce((s, it) => s + Number(it.net_piasters), 0);
    const sumShare = items.reduce((s, it) => s + Number(it.patient_share_piasters), 0);
    const sumContract = items.reduce((s, it) => s + Number(it.unit_contract_piasters) * Number(it.quantity), 0);
  assert.equal(Number(claim.net_payable_piasters), sumNet, 'claim net = sum of line nets');
  assert.equal(sumNet + sumShare, sumContract, 'calculated = share + net');
  } finally { await app.close(); }
});
