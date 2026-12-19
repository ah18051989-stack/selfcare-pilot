// تحميل خدمات الأسنان على القاعدة الحية (البذور مش بتشتغل على قاعدة موجودة)
import { openDb, q } from '../src/db/index.js';

const db = openDb('live', { driver: 'pg', databaseUrl: process.env.DATABASE_URL, reset: false });

const services = [
  ['DENT-FILL', 'Dental filling', 90000, 2000, 20000, 500, 'Composite filling for one tooth', 0, 4],
  ['DENT-EXT', 'Tooth extraction', 120000, 2000, 25000, 500, 'Simple extraction of one tooth', 0, 2],
  ['DENT-RCT', 'Root canal treatment', 250000, 2000, 40000, 500, 'Root canal treatment for one tooth', 1, 1],
  ['DENT-CROWN', 'Dental crown', 300000, 2000, 50000, 500, 'Crown for one tooth', 1, 1],
];

for (const [code, name, price, shareBps, cap, adminBps, description, pre, limit] of services) {
  const existing = q.get(db, 'SELECT id FROM services WHERE code = ?', code);
  if (existing) { console.log('exists', code); continue; }
  q.run(db, `INSERT INTO services (code, name, category, description, unit, requires_preapproval,
    annual_limit_count, contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps, requires_tooth)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,1)`,
  code, name, 'Dental', description, 'Tooth', pre, limit, price, shareBps, cap, adminBps);
  console.log('added', code);
}

// تغطية الوثيقة للتصنيف الجديد
const policies = q.all(db, 'SELECT id FROM policies');
for (const p of policies) {
  const has = q.get(db, `SELECT id FROM policy_coverages WHERE policy_id = ? AND scope = 'category' AND category = 'Dental'`, p.id);
  if (!has) {
    q.run(db, `INSERT INTO policy_coverages (policy_id, scope, category, coverage, note) VALUES (?, 'category', 'Dental', 'covered', NULL)`, p.id);
    console.log('coverage added for policy', p.id);
  }
}

// أسعار الأسنان عند الطبيب والعيادة والمستشفى
const providers = q.all(db, "SELECT id, type FROM providers WHERE active = 1 AND type IN ('doctor','clinic','hospital')");
const prices = { doctor: 95000, clinic: 92000, hospital: 96000 };
for (const p of providers) {
  for (const [code] of services) {
    const svc = q.get(db, 'SELECT id FROM services WHERE code = ?', code);
    if (!svc) continue;
    const price = Math.round(prices[p.type] * (code === 'DENT-EXT' ? 1.35 : code === 'DENT-RCT' ? 2.8 : code === 'DENT-CROWN' ? 3.3 : 1));
    q.run(db, `INSERT INTO price_list_items (provider_id, service_id, price_piasters, active, updated_at)
               VALUES (?,?,?,1,?)
               ON CONFLICT (provider_id, service_id) DO UPDATE SET price_piasters = excluded.price_piasters`,
    p.id, svc.id, price, new Date().toISOString());
  }
}
console.log('done');
process.exit(0);
