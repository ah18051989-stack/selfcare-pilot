// حدود المشترك: البرنامج العلاجي اللي هو تابع له هو حدوده — الحد الأقصى، والحدود الفرعية للفئات، والتحمّلات.
// الحدود الفرعية جوه الحد الأقصى: كل صرف بيعدّ على الاتنين، واللي يخلص الأول بيقفل الفئة.
import { q } from '../db/index.js';

// فئات الكتالوج ← فئات حدود البرنامج
export const SERVICE_CATEGORY_TO_PROGRAM = {
  Dental: 'dental',
  Imaging: 'radiology',
  Labs: 'labs',
  Surgery: 'operations',
  Drugs: 'drugs',
  'Outpatient clinics': 'consultation',
  Physiotherapy: 'physiotherapy',
  Immunology: null,
};

export const programCategoryOf = (serviceCategory) => SERVICE_CATEGORY_TO_PROGRAM[String(serviceCategory || '')] || null;

const periodStart = (policy) => {
  if (policy && policy.start_date) return String(policy.start_date).slice(0, 10);
  return `${new Date().getUTCFullYear()}-01-01`;
};

// استهلاك المشترك لكل فئة برنامج من مطالباته (بدون المرفوض)
export function consumptionByProgramCategory(db, { memberId, policy }) {
  const rows = q.all(db, `SELECT s.category AS service_category,
                                 COALESCE(SUM(COALESCE(c.invoice_amount_piasters, c.net_payable_piasters, 0)), 0) AS consumed
                          FROM claims c JOIN services s ON s.id = c.service_id
                          WHERE c.member_id = ? AND c.status <> 'rejected' AND c.created_at >= ?
                          GROUP BY s.category`, memberId, periodStart(policy));
  const byCategory = {};
  let total = 0;
  for (const row of rows) {
    const amount = Number(row.consumed || 0);
    total += amount;
    const key = programCategoryOf(row.service_category);
    if (key) byCategory[key] = (byCategory[key] || 0) + amount;
  }
  return { byCategory, total };
}

// صورة حدود المشترك: البرنامج، الحد الأقصى، والفئات بحدودها الفرعية وتحملها واستهلاكها
export function memberProgramLimits(db, user, policy) {
  const program = user && user.program_id
    ? q.get(db, 'SELECT * FROM policy_programs WHERE id = ?', user.program_id)
    : (policy ? q.get(db, 'SELECT * FROM policy_programs WHERE policy_id = ? AND active = 1 ORDER BY id LIMIT 1', policy.id) : null);
  if (!program) return null;
  const limits = q.all(db, 'SELECT * FROM program_limits WHERE program_id = ? ORDER BY id', program.id);
  const usage = consumptionByProgramCategory(db, { memberId: user.id, policy });
  const max = Number(program.annual_max_piasters || 0);
  const total = usage.total;
  const categories = limits.map((row) => {
    const consumed = Number(usage.byCategory[row.category] || 0);
    const subLimit = Number(row.sub_limit_piasters || 0);
    const remainingSub = subLimit > 0 ? Math.max(0, subLimit - consumed) : null;
    const remainingMax = Math.max(0, max - consumed);
    return {
      key: row.category,
      sub_limit: subLimit,
      copay_bps: Number(row.copay_bps || 0),
      consumed,
      remaining_sub: remainingSub,
      remaining_max: remainingMax,
      // اللي يخلص الأول بيقفل الفئة: الحد الفرعي أو المتبقي من الحد الأقصى
      blocked: remainingMax <= 0 || (remainingSub !== null && remainingSub <= 0),
    };
  });
  return {
    program,
    max,
    consumed: total,
    remaining: Math.max(0, max - total),
    categories,
  };
}

// نسبة التحمّل بتتقرا من برنامج المشترك: فئة الخدمة ← فئة البرنامج ← copay_bps.
// مفيش رقم تحمّل على الخدمة نفسها — البرنامج هو المصدر الوحيد.
export function copayBpsForService(db, memberId, service) {
  if (!memberId || !service) return 0;
  const member = q.get(db, 'SELECT program_id FROM users WHERE id = ?', memberId);
  if (!member || !member.program_id) return 0;
  const category = programCategoryOf(service.category);
  if (!category) return 0;
  const row = q.get(db, 'SELECT copay_bps FROM program_limits WHERE program_id = ? AND category = ?', member.program_id, category);
  return row ? Number(row.copay_bps || 0) : 0;
}
