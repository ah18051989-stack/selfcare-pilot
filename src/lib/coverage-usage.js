// ===== استهلاك التغطية =====
// التغطية بتتستهلك بسعر الخدمة بعد خصم تحمّل المشترك (الـ co-pay)، مش بالسعر الكامل.
// مثال: خدمة بـ 50,000 وتحمّل 10% → التغطية بتتستهلك 45,000.
// وخصم التعاقد مش بيستهلك تغطية، لأن الحساب بيتم على سعر التعاقد (billable) مش على سعر الفاتورة.
import { q } from '../db/index.js';

// المبلغ اللي بيتحسب على التغطية للمطالبة الواحدة
export const coverageConsumedOf = (claim) => {
  const billable = Number(claim.billable_piasters ?? claim.unit_price_piasters ?? 0);
  const share = Number(claim.patient_share_piasters || 0);
  return Math.max(0, billable - share);
};

const FROM_YEAR = (year) => `${year}-01-01T00:00:00Z`;

// التعبيـر المشترك: سعر التعاقد ناقص تحمّل المشترك (بيشتغل على SQLite وPostgres)
const CONSUMED_SQL = `CASE WHEN COALESCE(c.billable_piasters, c.unit_price_piasters, 0) - COALESCE(c.patient_share_piasters, 0) > 0
                            THEN COALESCE(c.billable_piasters, c.unit_price_piasters, 0) - COALESCE(c.patient_share_piasters, 0)
                            ELSE 0 END`;

// استهلاك التغطية لكل خدمة لمشترك في سنة معينة
export function coverageByService(db, { memberId, year = new Date().getUTCFullYear() }) {
  const rows = q.all(db, `SELECT c.service_id,
                                 COALESCE(SUM(${CONSUMED_SQL}), 0) AS consumed,
                                 COUNT(*) AS claims
                          FROM claims c
                          WHERE c.member_id = ? AND c.status <> 'rejected' AND c.created_at >= ?
                          GROUP BY c.service_id`, memberId, FROM_YEAR(year));
  return new Map(rows.map((r) => [Number(r.service_id), { consumed: Number(r.consumed), claims: Number(r.claims) }]));
}

// إجمالي استهلاك التغطية للمشترك في سنة
export function coverageTotalForMember(db, { memberId, year = new Date().getUTCFullYear() }) {
  const row = q.get(db, `SELECT COALESCE(SUM(${CONSUMED_SQL}), 0) AS consumed
                         FROM claims c WHERE c.member_id = ? AND c.status <> 'rejected' AND c.created_at >= ?`,
  memberId, FROM_YEAR(year));
  return Number((row && row.consumed) || 0);
}

// إجمالي استهلاك التغطية على وثيقة كاملة
export function coverageTotalForPolicy(db, { policyId, year = new Date().getUTCFullYear() }) {
  const row = q.get(db, `SELECT COALESCE(SUM(${CONSUMED_SQL}), 0) AS consumed
                         FROM claims c JOIN users u ON u.id = c.member_id
                         WHERE u.policy_id = ? AND c.status <> 'rejected' AND c.created_at >= ?`,
  policyId, FROM_YEAR(year));
  return Number((row && row.consumed) || 0);
}
