// ===== الاستقطاعات على المطالبة المجمعة =====
// الاستقطاع بيخص تسوية مقدم الخدمة مع الشركة بس. مابيلمسش رصيد المشترك ولا الـmember_ledger خالص.
import { q } from '../db/index.js';

// الأنواع: نوعين ليهم رد من مقدم الخدمة، وتلاتة نهائية مالهمش رد
// لأن النظام المفروض بيحسبها صح من الأول.
export const DEDUCTION_CATEGORIES = {
  documents: { needsResponse: true, labelAr: 'نقص تقرير ومستندات', labelEn: 'Missing report and documents' },
  medical: { needsResponse: true, labelAr: 'خصم طبي', labelEn: 'Medical deduction' },
  max_limit: { needsResponse: false, labelAr: 'تجاوز الحد الأقصى', labelEn: 'Exceeding the maximum limit' },
  contract_discount: { needsResponse: false, labelAr: 'عدم تطبيق خصم التعاقد بالشكل الصحيح', labelEn: 'Contract discount not applied correctly' },
  copay: { needsResponse: false, labelAr: 'عدم تحصيل التحمّل بالشكل الصحيح', labelEn: 'Co-pay not collected correctly' },
};

export const DEDUCTION_KEYS = Object.keys(DEDUCTION_CATEGORIES);

export const deductionNeedsResponse = (category) => Boolean(DEDUCTION_CATEGORIES[category]?.needsResponse);

// حالة الاستقطاع: with_provider ← رد مقدم الخدمة ← with_claims ← قرار الكليمز
export const DEDUCTION_STATUS = {
  with_provider: 'مع مقدم الخدمة',
  with_claims: 'مع الكليمز',
  upheld: 'مؤكد (إشعار خصم)',
  refunded: 'اترد بالكامل',
  partially_refunded: 'اترد جزء',
};

export const deductionsFor = (db, batchId) => q.all(db, `
  SELECT d.*, c.claim_no, c.invoice_no, u.full_name AS responded_by_name, du.full_name AS decided_by_name
  FROM claim_deductions d
  LEFT JOIN claims c ON c.id = d.claim_id
  LEFT JOIN users u ON u.id = d.provider_responded_by
  LEFT JOIN users du ON du.id = d.claims_decided_by
  WHERE d.batch_id = ?
  ORDER BY d.id`, batchId);

export const deductionTotals = (rows) => {
  const sum = (fn) => rows.reduce((total, row) => total + Number(fn(row) || 0), 0);
  return {
    applied: sum((r) => r.amount_piasters),
    notice: sum((r) => (r.status === 'upheld' ? r.amount_piasters : r.status === 'partially_refunded' ? Number(r.amount_piasters) - Number(r.refund_piasters) : 0)),
    refunded: sum((r) => (r.status === 'refunded' ? r.amount_piasters : r.status === 'partially_refunded' ? r.refund_piasters : 0)),
    open: rows.filter((r) => r.status === 'with_provider' || r.status === 'with_claims').length,
    awaitingClaims: rows.filter((r) => r.status === 'with_claims').length,
  };
};

// بعد أي رد أو قرار بنعيد حساب حالة الاستقطاعات على المطالبة
export const refreshBatchDeductions = (db, batchId, at) => {
  const rows = q.all(db, 'SELECT * FROM claim_deductions WHERE batch_id = ?', batchId);
  if (!rows.length) {
    q.run(db, "UPDATE claim_batches SET deduction_status = 'none', final_deduction_piasters = 0, notice_piasters = 0, refunded_piasters = 0, updated_at = ? WHERE id = ?", at, batchId);
    return;
  }
  const totals = deductionTotals(rows);
  const status = rows.some((r) => r.status === 'with_provider') ? 'with_provider'
    : rows.some((r) => r.status === 'with_claims') ? 'with_claims'
      : 'settled';
  q.run(db, `UPDATE claim_batches SET deduction_status = ?, final_deduction_piasters = ?, notice_piasters = ?, refunded_piasters = ?, updated_at = ? WHERE id = ?`,
    status, totals.applied, totals.notice, totals.refunded, at, batchId);
};
