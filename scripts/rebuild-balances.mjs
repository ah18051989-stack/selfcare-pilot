// إعادة بناء الأرصدة المخزّنة من الحركات + مطابقة كاملة مع الحساب على الطاير
import { openDb, migrate, q } from '../src/db/index.js';
import { rebuildProviderBalances, rebuildApprovalStats, refreshAnalytics } from '../src/lib/balances.js';

const DBFILE = process.env.LT_DB || '/tmp/lt5m.db';
const db = openDb(DBFILE);
migrate(db);
const t0 = Date.now();
const res = rebuildProviderBalances(db, { reason: 'rebuild', audit: false });
console.log('مقدمين:', res.providers, '| اتغيّر رصيدهم:', res.changed, '| مش مطابق:', res.mismatches.length, '| الزمن:', Date.now() - t0, 'ms');
if (res.mismatches.length) {
  console.log('أمثلة عدم تطابق:');
  res.mismatches.slice(0, 5).forEach((m) => console.log('  مقدم ' + m.providerId + ': مخزّن ' + m.stored + ' ≠ محسوب ' + m.computed));
} else {
  console.log('المطابقة 100%: كل رصيد مخزّن = الرصيد المحسوب من الحركات');
}
const st = rebuildApprovalStats(db);
console.log('عدّادات الموافقات:', JSON.stringify(st));
const an = refreshAnalytics(db);
console.log('تحليلات مجمّعة: شهور', an.months, '| فئات', an.categories);
const sample = q.all(db, `SELECT pb.provider_id, pb.net_piasters, pb.paid_piasters, pb.notice_piasters, pb.balance_piasters, pb.invoices
  FROM provider_balances pb ORDER BY pb.balance_piasters DESC LIMIT 3`);
console.log('أعلى 3 أرصدة:', JSON.stringify(sample));
process.exit(0);
