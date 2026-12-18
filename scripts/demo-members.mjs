// بيانات ديمو المشتركين: 10 مشتركين (5 لكل شركة) و5 موافقات مسبقة لكل واحد، وتحمّل 10% على الأدوية.
// التشغيل المحلي: node scripts/demo-members.mjs
// التشغيل على القاعدة الحية: DATABASE_URL=... node scripts/demo-members.mjs --live
// السكربت idempotent: تشغيله مرتين مش بيكرر ولا بيمسح أي بيانات موجودة.
import bcrypt from 'bcryptjs';
import { openDb, migrate, q } from '../src/db/index.js';
import { nextCode } from '../src/lib/codes.js';

const live = process.argv.includes('--live');
const PASSWORD = 'Pilot@12345';
const DRUG_LOADING_BPS = 1000; // 10% تحمّل على الأدوية
const PER_COMPANY = 5;

// الخمس موافقات: كشف، أدوية، أشعة، عملية، تحاليل — بحدود كمية وسقوف واقعية من أسعار الخدمات
const PLANS = [
  { code: 'CONSULT-01', kind: 'standard', quantity: 3, months: null, reason: 'Consultations with a specialist during the year.' },
  { code: 'DRUG-30', kind: 'chronic', quantity: 6, months: 1, reason: 'Monthly chronic prescription — one dispense per month.' },
  { code: 'RAD-MRI', kind: 'standard', quantity: 1, months: null, reason: 'Imaging: MRI when the doctor requests it.' },
  { code: 'SURG-APP', kind: 'standard', quantity: 1, months: null, reason: 'Surgery: one procedure within the year.' },
  { code: 'LAB-CBC', kind: 'standard', quantity: 4, months: null, reason: 'Lab tests: complete blood count up to four times.' },
];

const dayStr = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

const dbPath = live ? 'live' : 'data/selfcare.db';
// ملاحظة مهمة: ':memory:' بتخلي migrate يمسح الجداول. على القاعدة الحية بنستخدم مسار اسمي عشان مفيش reset.
const db = openDb(dbPath, live ? { driver: 'pg', databaseUrl: process.env.DATABASE_URL, reset: false } : { driver: 'sqlite' });
migrate(db);

const hash = await bcrypt.hash(PASSWORD, 10);
const year = new Date().getFullYear();

const companies = q.all(db, `SELECT c.id, c.name, c.code, p.id AS policy_id, p.policy_no
                             FROM companies c JOIN policies p ON p.company_id = c.id
                             ORDER BY c.id, p.id`);
if (!companies.length) {
  console.error('مفيش شركات ولا وثائق في القاعدة — شغّل الـ seed الأول.');
  process.exit(1);
}
// وثيقة واحدة لكل شركة (الأولى لو فيه أكتر)
const perCompany = new Map();
for (const row of companies) if (!perCompany.has(row.id)) perCompany.set(row.id, row);

const services = new Map(q.all(db, `SELECT id, code, name, category, contract_price_piasters
                                    FROM services WHERE code IN (${PLANS.map(() => '?').join(',')})`,
  ...PLANS.map((p) => p.code)).map((s) => [s.code, s]));
const missing = PLANS.filter((p) => !services.has(p.code)).map((p) => p.code);
if (missing.length) {
  console.error('خدمات ناقصة في القاعدة: ' + missing.join(', '));
  process.exit(1);
}

const stats = { membersCreated: 0, membersSkipped: 0, authsCreated: 0, authsSkipped: 0, loadingSet: 0 };

const ensureMember = (company, index) => {
  const slug = String(company.code || 'CO').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const email = `member.${slug}${index}@demo.local`;
  const existing = q.get(db, 'SELECT * FROM users WHERE email = ?', email);
  if (existing) {
    stats.membersSkipped += 1;
    if (Number(existing.drug_loading_bps || 0) !== DRUG_LOADING_BPS) {
      q.run(db, 'UPDATE users SET drug_loading_bps = ? WHERE id = ?', DRUG_LOADING_BPS, existing.id);
      stats.loadingSet += 1;
    }
    return existing;
  }
  const name = `${company.name} member ${index}`;
  const employeeNo = `${String(company.code || 'EMP').toUpperCase()}-${String(2000 + company.id * 10 + index)}`;
  const res = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, provider_id, policy_id,
                        drug_loading_bps, locale, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    email, hash, name, 'member', employeeNo, null, company.policy_id, DRUG_LOADING_BPS, 'ar',
    new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
  stats.membersCreated += 1;
  return q.get(db, 'SELECT * FROM users WHERE id = ?', res.lastId);
};

const ensureAuth = (member, plan) => {
  const service = services.get(plan.code);
  const already = q.get(db, `SELECT pa.id FROM pre_authorizations pa
                             JOIN pre_authorization_services pas ON pas.auth_id = pa.id
                             WHERE pa.member_id = ? AND pas.service_id = ? AND pa.status = 'active'`,
    member.id, service.id);
  if (already) { stats.authsSkipped += 1; return; }
  const cap = Number(service.contract_price_piasters || 0) * plan.quantity;
  const authNo = nextCode(db, { table: 'pre_authorizations', column: 'auth_no', prefix: 'PA' });
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const res = q.run(db, `INSERT INTO pre_authorizations
    (auth_no, member_id, provider_id, kind, status, valid_from, valid_to, quantity_limit, quantity_used,
     monthly_count, amount_cap_piasters, amount_used_piasters, reason, notes, created_by, created_at, updated_at)
    VALUES (?,?,?,?, 'active', ?,?,?,0,?,?,0,?,?,?,?,?)`,
    authNo, member.id, null, plan.kind, dayStr(-7), dayStr(180), plan.quantity,
    plan.months, cap, plan.reason,
    `Demo pre-approval for ${service.name} (${service.category}).`, null, now, now);
  q.run(db, 'INSERT INTO pre_authorization_services (auth_id, service_id) VALUES (?,?)', res.lastId, service.id);
  stats.authsCreated += 1;
};

for (const company of perCompany.values()) {
  for (let i = 1; i <= PER_COMPANY; i += 1) {
    const member = ensureMember(company, i);
    for (const plan of PLANS) ensureAuth(member, plan);
  }
}

console.log(JSON.stringify({
  driver: db.driver,
  companies: [...perCompany.values()].map((c) => `${c.name} (${c.policy_no})`),
  ...stats,
  membersTotal: q.get(db, "SELECT COUNT(*) AS n FROM users WHERE role = 'member'").n,
  activeAuths: q.get(db, "SELECT COUNT(*) AS n FROM pre_authorizations WHERE status = 'active'").n,
}, null, 1));
