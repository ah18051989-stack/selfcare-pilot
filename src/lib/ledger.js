// ===== رصيد المشترك =====
// السعر التقديري بيتحجز من رصيد المشترك عند الطلب، وبيتسوّى عند إغلاق الخدمة بالسعر النهائي:
// لو النهائي أقل، الفرق بيرجع للرصيد كحركة استرداد.
import { q } from '../db/index.js';
import { nowIso } from './dates.js';

export const LEDGER_KINDS = ['estimate', 'refund', 'adjust'];

export function postLedger(db, { memberId, approvalRequestId = null, kind, amountPiasters, note = null }) {
  const amount = Math.round(Number(amountPiasters) || 0);
  if (!amount) return null;
  const ins = q.run(db, `INSERT INTO member_ledger (member_id, approval_request_id, kind, amount_piasters, note, created_at)
                         VALUES (?,?,?,?,?,?)`, memberId, approvalRequestId, kind, amount, note, nowIso());
  return ins.lastId;
}

// الرصيد المحجوز على المشترك = مجموع الحركات
export function memberBalance(db, memberId) {
  const row = q.get(db, 'SELECT COALESCE(SUM(amount_piasters), 0) AS held FROM member_ledger WHERE member_id = ?', memberId);
  return Number((row && row.held) || 0);
}

export function ledgerOfRequest(db, approvalRequestId) {
  return q.all(db, 'SELECT * FROM member_ledger WHERE approval_request_id = ? ORDER BY id', approvalRequestId);
}

// حجز التقديري على الرصيد
export function chargeEstimate(db, { memberId, approvalRequestId, amountPiasters, note = null }) {
  return postLedger(db, { memberId, approvalRequestId, kind: 'estimate', amountPiasters, note });
}

// استرداد فرق عند الإغلاق بسعر أقل
export function refundDifference(db, { memberId, approvalRequestId, amountPiasters, note = null }) {
  return postLedger(db, { memberId, approvalRequestId, kind: 'refund', amountPiasters: -Math.abs(Number(amountPiasters) || 0), note });
}
