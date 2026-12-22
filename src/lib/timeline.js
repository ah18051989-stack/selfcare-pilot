// ===== سجل الكيان: التواريخ والحالات ومين عمل كل خطوة =====
// مصدرين: طوابع الحالة على الكيان نفسه، وسجل التدقيق العام (audit_events) للكيان ده.
import { q } from '../db/index.js';

const userName = (db, id) => {
  if (!id) return null;
  const row = q.get(db, 'SELECT full_name, role FROM users WHERE id = ?', id);
  return row ? `${row.full_name}` : null;
};

// أحداث التدقيق لكيان معيّن، بالأسماء
export function entityEvents(db, entity, entityId, limit = 60) {
  const rows = q.all(db, `SELECT a.id, a.action, a.details, a.created_at, a.actor_id, u.full_name AS actor_name, u.role AS actor_role
    FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id
    WHERE a.entity = ? AND a.entity_id = ?
    ORDER BY a.created_at ASC, a.id ASC LIMIT ?`, entity, String(entityId), limit);
  return rows.map((r) => ({
    at: r.created_at,
    action: r.action,
    actor: r.actor_name || (r.actor_id ? `#${r.actor_id}` : 'النظام'),
    actor_role: r.actor_role || null,
    details: r.details,
  }));
}

// التواريخ الأساسية لدورة الخدمة: كل بند فيه التاريخ ومين عمله
export function lifecycleDates(db, kind, row) {
  const out = [];
  const add = (label, at, by) => out.push({ label, at: at || null, by: by || null });
  if (kind === 'request') {
    add('تاريخ الخدمة (الزيارة)', row.visit_date || null, null);
    add('تاريخ الطلب', row.created_at, userName(db, row.created_by));
    add('تاريخ الموافقة/الرفض', row.decided_at, userName(db, row.decided_by));
    add('تاريخ استلام مقدم الخدمة', row.received_at, userName(db, row.received_by));
    add('تاريخ بدء الخدمة', row.started_at, userName(db, row.started_by));
    add('تاريخ تأكيد المشترك', row.member_confirmed_at, 'المشترك');
    add('تاريخ الانتهاء من الخدمة', row.delivered_at, userName(db, row.delivered_by));
  } else if (kind === 'claim') {
    add('تاريخ الخدمة (الزيارة)', row.visit_date || null, null);
    add('تاريخ استلام المطالبة', row.created_at, userName(db, row.created_by));
    add('تاريخ التسعير', row.calculated_at, userName(db, row.calculated_by));
    add('تاريخ الرفض', row.rejected_at || null, userName(db, row.rejected_by));
    add('تاريخ السداد', row.last_payment_at || null, userName(db, row.last_payment_by));
  } else if (kind === 'visit') {
    add('تاريخ الزيارة', row.visit_date || null, null);
    add('تاريخ فتح الزيارة', row.created_at, userName(db, row.created_by));
    add('تاريخ الإغلاق', row.closed_at || null, userName(db, row.closed_by));
  } else if (kind === 'batch') {
    add('تاريخ إنشاء المطالبة المجمعة', row.created_at, userName(db, row.created_by));
    add('المراجعة الإجرائية', row.procedural_reviewed_at, userName(db, row.procedural_reviewed_by));
    add('المراجعة الطبية', row.medical_reviewed_at, userName(db, row.medical_reviewed_by));
    add('المراجعة المالية', row.financial_reviewed_at, userName(db, row.financial_reviewed_by));
    add('القفل', row.closed_at, userName(db, row.closed_by));
    add('آخر تحديث', row.updated_at, null);
  }
  return out;
}

// آخر دفعة على مطالبة (تاريخ ومنفّذ)
export function lastPaymentOf(db, claimId) {
  return q.get(db, `SELECT p.created_at AS at, p.created_by AS by, u.full_name AS by_name, p.amount_piasters
    FROM payments p LEFT JOIN users u ON u.id = p.created_by
    WHERE p.claim_id = ? ORDER BY p.created_at DESC, p.id DESC LIMIT 1`, claimId);
}
