import { q } from '../db/index.js';
import { HttpError } from './validate.js';

// ===== تشخيصات الكشف =====
// الكشف ممكن يحمل أكتر من كود ICD-10 (بحد أدنى كود واحد). القواعد اللي بتمنع التعارض
// محفوظة في جدول diagnosis_conflicts، مش مكتوبة هنا، فأي إضافة بتحصل من غير نشر جديد.

export const DEFAULT_CONFLICT_RULES = [
  {
    codeA: 'I10',
    codeB: 'I95.9',
    reasonEn: 'Hypertension (I10) and hypotension (I95.9) cannot both be recorded on the same encounter.',
    reasonAr: 'ضغط عالي (I10) وضغط واطي (I95.9) مش ممكن يتسجلوا في نفس الكشف — راجع التشخيص.',
  },
  {
    codeA: 'E10.9',
    codeB: 'E11.9',
    reasonEn: 'Type 1 diabetes (E10.9) and type 2 diabetes (E11.9) cannot both be recorded on the same encounter.',
    reasonAr: 'سكري نوع 1 (E10.9) ونوع 2 (E11.9) مش ممكن يتسجلوا في نفس الكشف — راجع التشخيص.',
  },
];

const ordered = (a, b) => (String(a) <= String(b) ? [String(a), String(b)] : [String(b), String(a)]);

// Idempotent: adds any missing default rule, leaves edited rules alone.
export function ensureConflictRules(db, rules = DEFAULT_CONFLICT_RULES) {
  for (const rule of rules) {
    const [a, b] = ordered(rule.codeA, rule.codeB);
    const hit = q.get(db, 'SELECT id FROM diagnosis_conflicts WHERE code_a = ? AND code_b = ?', a, b);
    if (!hit) {
      q.run(db, `INSERT INTO diagnosis_conflicts (code_a, code_b, reason_en, reason_ar, active, created_at)
                 VALUES (?,?,?,?,1,?)`, a, b, rule.reasonEn, rule.reasonAr, new Date().toISOString());
    }
  }
}

// A form may send one code or several (repeated fields arrive as an array).
export function normalizeCodes(value) {
  const raw = Array.isArray(value) ? value : [value];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const code = String(item == null ? '' : item).trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

export function findConflict(db, codes) {
  const list = [...new Set(codes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean))];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const [a, b] = ordered(list[i], list[j]);
      const row = q.get(db,
        'SELECT reason_en, reason_ar FROM diagnosis_conflicts WHERE active = 1 AND code_a = ? AND code_b = ?', a, b);
      if (row) return { codeA: a, codeB: b, reason_en: row.reason_en, reason_ar: row.reason_ar };
    }
  }
  return null;
}

// Throws a 400 the person can read: the reason comes from the rule row, in the interface language.
export function assertNoConflicts(db, codes, locale) {
  const hit = findConflict(db, codes);
  if (!hit) return;
  const text = String(locale || '').toLowerCase() === 'ar' && hit.reason_ar ? hit.reason_ar : hit.reason_en;
  throw new HttpError(400, text);
}

export function diagnosesOf(db, visitId) {
  return q.all(db,
    'SELECT code, name_en, is_primary, position FROM visit_diagnoses WHERE visit_id = ? ORDER BY position, id', visitId);
}
