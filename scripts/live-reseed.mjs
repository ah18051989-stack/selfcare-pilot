// إعادة توليد البيانات التجريبية على قاعدة الإنتاج من جديد (بعد أخذ نسخة احتياطية)
// الاستخدام: node scripts/live-reseed.mjs --confirm
import { openDb, migrate, q, wipeTables, ALL_TABLES } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { rebuildProviderBalances, rebuildApprovalStats, refreshAnalytics } from '../src/lib/balances.js';

if (!process.argv.includes('--confirm')) {
  console.log('لازم --confirm عشان تمسح البيانات التجريبية');
  process.exit(1);
}

const db = openDb('live', { databaseUrl: process.env.DATABASE_URL, driver: 'pg' });
migrate(db);

const before = q.get(db, 'SELECT COUNT(*) AS c FROM users');
console.log('قبل المسح: مستخدمين', Number(before.c));

// نحتفظ بجدول الأكواد الطبية (ICD-10) لأنه مرجع مش بيانات تجريبية
const keep = new Set(['icd10_codes']);
wipeTables(db, ALL_TABLES.filter((t) => !keep.has(t)));
console.log('تم مسح البيانات التجريبية');

const res = await seed(db, { quiet: true });
console.log('seed:', JSON.stringify(res));

const bal = rebuildProviderBalances(db, { reason: 'reseed' });
console.log('أرصدة:', bal.providers, 'مقدم | مش مطابق:', bal.mismatches.length);
const st = rebuildApprovalStats(db);
console.log('عدّادات الموافقات مطابقة:', st.match, JSON.stringify(st.exact));
const an = refreshAnalytics(db);
console.log('تحليلات:', an.months, 'شهر |', an.categories, 'فئة');

const counts = {
  users: 'SELECT COUNT(*) c FROM users',
  members: "SELECT COUNT(*) c FROM users WHERE role = 'member'",
  providers: 'SELECT COUNT(*) c FROM providers',
  services: 'SELECT COUNT(*) c FROM services',
  price_items: 'SELECT COUNT(*) c FROM price_list_items',
  requests: 'SELECT COUNT(*) c FROM approval_requests',
  claims: 'SELECT COUNT(*) c FROM claims',
  claims_no_invoice: 'SELECT COUNT(*) c FROM claims WHERE invoice_no IS NULL',
  batches: 'SELECT COUNT(*) c FROM claim_batches',
  dispenses: 'SELECT COUNT(*) c FROM dispenses',
  visits: 'SELECT COUNT(*) c FROM visits',
  services_with_copay: 'SELECT COUNT(*) c FROM services WHERE patient_share_bps > 0',
  members_without_program: "SELECT COUNT(*) c FROM users WHERE role = 'member' AND program_id IS NULL",
  providers_without_prices: 'SELECT COUNT(*) c FROM providers p WHERE NOT EXISTS (SELECT 1 FROM price_list_items pl WHERE pl.provider_id = p.id)',
};
const out = {};
for (const [k, sql] of Object.entries(counts)) out[k] = Number(q.get(db, sql).c);
console.log(JSON.stringify(out, null, 1));
process.exit(0);
