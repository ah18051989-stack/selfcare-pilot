// قياس زمن كل استعلام في نظرة /admin على قاعدة الإنتاج (بدون سيرفر)
import { openDb, q } from '../src/db/index.js';
import { analytics } from '../src/lib/balances.js';
import fs from 'fs';
const url = process.env.DATABASE_URL || fs.readFileSync('/tmp/dburl.txt', 'utf8').trim();
const db = openDb('live', { databaseUrl: url, driver: 'pg' });
const t = (label, fn) => { const s = process.hrtime.bigint(); const r = fn(); const ms = Number(process.hrtime.bigint() - s) / 1e6; console.log(label.padEnd(22), ms.toFixed(1), 'ms'); return r; };
const stats = t('stats', () => q.get(db, `SELECT
    (SELECT COUNT(*) FROM users WHERE active = 1) AS users,
    (SELECT COUNT(*) FROM users WHERE role = 'provider' AND active = 1) AS provider_users,
    (SELECT COUNT(*) FROM providers WHERE active = 1) AS providers,
    (SELECT COUNT(*) FROM providers WHERE type = 'doctor' AND active = 1) AS doctors,
    (SELECT COUNT(*) FROM services WHERE active = 1) AS services,
    (SELECT COUNT(*) FROM price_list_items WHERE active = 1) AS prices,
    (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open_requests`));
const ct = t('claimTotals', () => q.get(db, `SELECT COALESCE(SUM(invoices),0) live_claims, COALESCE(SUM(open_invoices),0) open_claims,
  COALESCE(SUM(billed_piasters),0) billed, COALESCE(SUM(paid_piasters),0) paid_out FROM provider_balances`));
t('rejected', () => q.get(db, "SELECT COUNT(*) AS n FROM claims WHERE status = 'rejected'"));
t('swProviders', () => q.all(db, 'SELECT id, name FROM providers WHERE active = 1 ORDER BY name LIMIT 200'));
t('recentEvents', () => q.all(db, `SELECT a.*, u.full_name AS actor_name FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.id DESC LIMIT 8`));
t('analytics', () => analytics(db));
t('topProviders', () => q.all(db, `SELECT p.name, pb.invoices AS claims, pb.net_piasters AS net, pb.paid_piasters AS paid FROM provider_balances pb JOIN providers p ON p.id = pb.provider_id ORDER BY pb.net_piasters DESC LIMIT 5`));
t('openReq', () => q.get(db, "SELECT COUNT(*) AS n FROM approval_requests WHERE status IN ('pending','documents_requested')"));
t('approvalStats', () => q.get(db, 'SELECT * FROM approval_stats LIMIT 1'));
t('docStats', () => q.get(db, `SELECT SUM(CASE WHEN status = 'requested' THEN 1 ELSE 0 END) requested, SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END) received, COUNT(*) total FROM documents`));
t('recentRequests', () => q.all(db, `SELECT ar.*, s.name AS service_name, p.name AS provider_name, m.full_name AS member_name FROM approval_requests ar JOIN services s ON s.id = ar.service_id JOIN providers p ON p.id = ar.provider_id JOIN users m ON m.id = ar.member_id ORDER BY ar.created_at DESC LIMIT 6`));
t('network', () => q.all(db, `SELECT p.*, COALESCE(acc.accounts,0) accounts, COALESCE(pr.prices,0) prices FROM providers p
  LEFT JOIN (SELECT provider_id, COUNT(*) accounts FROM users WHERE provider_id IS NOT NULL GROUP BY provider_id) acc ON acc.provider_id = p.id
  LEFT JOIN (SELECT provider_id, COUNT(*) prices FROM price_list_items GROUP BY provider_id) pr ON pr.provider_id = p.id
  ORDER BY p.active DESC, p.name`));
const s2 = process.hrtime.bigint();
t('TOTAL again (all)', () => {
  q.get(db, `SELECT (SELECT COUNT(*) FROM users WHERE active = 1) AS u`);
  analytics(db);
  q.all(db, `SELECT p.* FROM providers p`);
});
process.exit(0);
