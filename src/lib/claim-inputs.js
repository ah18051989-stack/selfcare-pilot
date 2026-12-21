// ===== مدخلات حساب المطالبة: مصدر واحد لكل رقم =====
// تحمّل المشترك: من برنامج المشترك حسب فئة الخدمة (مفيش تحمّل على الخدمة ولا تحمّل إضافي على المشترك).
// المصاريف الإدارية: من عقد مقدم الخدمة (نسبة + قاعدة)، والخدمة مجرد احتياطي لو العقد مش محدد.
import { q } from '../db/index.js';
import { copayBpsForService } from './program-limits.js';

export function copayForClaim(db, memberId, serviceCategory) {
  return copayBpsForService(db, memberId, { category: serviceCategory });
}

export function adminFeeForClaim(db, providerId, fallbackBps = 0) {
  const row = providerId
    ? q.get(db, 'SELECT admin_fee_bps, admin_fee_base FROM providers WHERE id = ?', providerId)
    : null;
  return {
    // نفس قاعدة الحساب القديمة: عقد المقدم، ولو مش محدد (صفر/فاضي) نسبة الخدمة
    bps: Number((row && row.admin_fee_bps) || fallbackBps || 0),
    base: (row && row.admin_fee_base) || 'net',
  };
}
