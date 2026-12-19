// الأهلية: هل المشترك يقدر يطلب الخدمة دي دلوقتي؟
// فترة الانتظار، والحدود (الحد الأقصى للبرنامج والحد الفرعي للفئة) — اللي يخلص الأول بيقفل الفئة.
import { q } from '../db/index.js';
import { memberProgramLimits, programCategoryOf } from './program-limits.js';

const daysBetween = (fromIso, to = new Date()) => {
  const from = new Date(String(fromIso || '').slice(0, 10) + 'T00:00:00Z');
  if (Number.isNaN(from.getTime())) return null;
  return Math.floor((to.getTime() - from.getTime()) / 86400000);
};

export function checkEligibility(db, { user, service, policy }) {
  const policyRow = policy || (user && user.policy_id ? q.get(db, 'SELECT * FROM policies WHERE id = ?', user.policy_id) : null);
  if (!policyRow) return { ok: false, reason: 'المشترك مش مربوط بوثيقة، فمفيش تغطية تتحدد.' };

  // فترة الانتظار من بداية الوثيقة
  const waiting = Number(policyRow.waiting_days || 0);
  if (waiting > 0) {
    const elapsed = daysBetween(policyRow.start_date);
    if (elapsed !== null && elapsed < waiting) {
      return {
        ok: false,
        reason: `فترة الانتظار على الوثيقة ${waiting} يوم من ${String(policyRow.start_date).slice(0, 10)}، وفاضل ${waiting - elapsed} يوم.`,
      };
    }
  }

  // الحدود: الحد الأقصى للبرنامج والحد الفرعي للفئة
  const limits = memberProgramLimits(db, user, policyRow);
  if (!limits) return { ok: true };
  if (limits.remaining <= 0) {
    return { ok: false, reason: `حد التغطية في برنامجك خلص (${(limits.max / 100).toFixed(2)} ج.م).` };
  }
  const category = programCategoryOf(service && service.category);
  if (category) {
    const row = limits.categories.find((c) => c.key === category);
    if (row && row.remaining_sub !== null && row.remaining_sub <= 0) {
      return { ok: false, reason: `الحد الفرعي لفئة ${category} في برنامجك خلص، والخدمة دي مش مغطاة بعد كده.` };
    }
  }
  return { ok: true, limits };
}
