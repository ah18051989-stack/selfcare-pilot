// ===== عرض سبب القرار بلغة الواجهة =====
// السبب بيتخزن بالإنجليزي (سجل للمراجعة)، وبيتعرض مترجم للغة المستخدم من المفتاح والوسائط.
export function localizedReason(t, row) {
  if (!row || !row.decision_reason_key) return (row && row.decision_reason) || '';
  let args = {};
  try { args = JSON.parse(row.decision_reason_args || '{}') || {}; } catch { args = {}; }
  const parts = [t(row.decision_reason_key, args)];
  if (args.visit_no) parts.push(t('reason.encounter_ref', { visit: args.visit_no }));
  if (args.doctor) parts.push(t('reason.issued_by', { doctor: args.doctor }));
  if (args.pre_auth) parts.push(t('reason.under_pre_auth', { auth: args.pre_auth }));
  if (args.free_follow_up) parts.push(t('reason.free_follow_up'));
  return parts.filter(Boolean).join(' — ') + '.';
}
