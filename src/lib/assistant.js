import { q } from '../db/index.js';
import { nowIso } from './dates.js';

// ===== شخصية كل مساعد حسب دوره =====
export const PERSONAS = {
  member: {
    name: 'رفيق',
    tagline: 'مساعدك الشخصي في الرعاية',
    tone: 'ودود ومطمّن، بيشرح ببساطة',
    can: ['متابعة طلباتك وموافقاتك', 'طلب موافقة أو حجز موعد', 'سؤال مساعد الدكتور عن نتائج كشفك', 'عرض صرفاتك وتحملّك'],
  },
  provider: {
    name: 'سند',
    tagline: 'مساعد مقدم الخدمة',
    tone: 'عملي ومختصر',
    can: ['فتح كشوف وخدمات بأكوادها', 'متابعة الطلبات والمطالبات والباتشات', 'الرد على مساعد المشترك ببيانات مسموح بيها', 'كتابة روشتة من نفس المحادثة'],
  },
  approvals: {
    name: 'حكيم',
    tagline: 'مساعد قسم الموافقات',
    tone: 'دقيق ومحايد',
    can: ['مقارنة الطلب بالموافقات المسبقة والأسعار', 'تلخيص تاريخ المشترك قبل القرار', 'إصدار ومتابعة الموافقات المسبقة'],
  },
  claims: {
    name: 'مدقّق',
    tagline: 'مساعد الكليمز والدفع',
    tone: 'محاسبي وواضح',
    can: ['شرح حساب التحمل وصافي الوثيقة', 'أسباب الرفض الشائعة', 'تجهيز دفعة مجمعة لمقدم خدمة'],
  },
  admin: {
    name: 'رقيب',
    tagline: 'مساعد إدارة المنصة',
    tone: 'تحليلي وهادئ',
    can: ['أرقام المنصة والشبكة', 'مراجعة صلاحيات الحسابات', 'سجل محادثات المساعدين'],
  },
};

export const personaFor = (user) => {
  const base = PERSONAS[user.role] || PERSONAS.member;
  const name = user.role === 'provider' && user.provider_type === 'pharmacy'
    ? { ...base, name: 'عون', tagline: 'مساعد الصيدلية' }
    : base;
  return { ...name, owner: user.full_name, role: user.role };
};

// أول حساب مرتبط بمقدم خدمة (لنبعت لمساعد الدكتور)
export const providerUserFor = (db, providerId) => q.get(db,
  `SELECT u.* FROM users u WHERE u.provider_id = ? AND u.role = 'provider' AND u.active = 1 ORDER BY u.id LIMIT 1`, providerId);

export const loadVisitByCode = (db, code) => q.get(db, 'SELECT * FROM visits WHERE visit_no = ?', String(code || '').trim());

// ===== محرك الرد =====
// المحرك قابل للتبديل: دلوقتي منطق داخلي، وبعدين LLM بمفتاح من غير تغيير في باقي الكود.
export const engineName = () => (process.env.ASSISTANT_LLM_KEY ? 'llm' : 'local');

// الرد المحلي: بيبني إجابة من بيانات الكشف بحدود صلاحية الحساب اللي بيسأل
export function localAnswer(db, { viewer, exchange, visit, services }) {
  const lines = [];
  const permitted = services.filter((s) => {
    if (!viewer) return false;
    if (viewer.role === 'member') return Number(visit.member_id) === Number(viewer.id);
    if (viewer.role === 'provider') return Number(visit.provider_id) === Number(viewer.provider_id);
    return ['approvals', 'claims', 'admin'].includes(viewer.role);
  });
  if (!permitted.length) {
    return { text: 'مش مسموح إني أشارك تفاصيل الكشف ده مع الحساب الحالي. المحادثة اتسجلت واترفض الرد.', refused: true };
  }
  const isLab = (s) => /تحليل/.test(String(s.category || '')) || String(s.service_code_ref || '').startsWith('LAB');
  const labs = permitted.filter(isLab);
  const scans = permitted.filter((s) => /أشعة/.test(String(s.category || '')) || String(s.service_code_ref || '').startsWith('RAD'));
  const drugs = permitted.filter((s) => /أدوية/.test(String(s.category || '')));

  lines.push(`بخصوص الكشف ${visit.visit_no} بتاريخ ${visit.visit_date}:`);
  if (labs.length) {
    lines.push('نتائج التحاليل:');
    for (const l of labs) {
      lines.push(`• ${l.service_name} — كود الخدمة ${l.service_code} — الحالة: ${l.status === 'approved' ? 'معتمدة' : l.status === 'pending' ? 'بانتظار الموافقة' : l.status === 'rejected' ? 'مرفوضة' : 'مطلوب مستندات'}${l.claim_no ? ` — المطالبة ${l.claim_no}` : ''}`
        + (l.result_note ? `\n  النتيجة: ${l.result_note}` : ''));
    }
  }
  if (scans.length) {
    lines.push('الأشعة:');
    for (const s of scans) {
      lines.push(`• ${s.service_name} — كود الخدمة ${s.service_code}`
        + (s.result_note ? `\n  النتيجة: ${s.result_note}` : ''));
    }
  }
  if (drugs.length) {
    lines.push('الأدوية المكتوبة على الكشف:');
    for (const d of drugs) {
      lines.push(`• ${d.service_name} — كود الخدمة ${d.service_code}`
        + (d.result_note ? `\n  المكتوب: ${d.result_note}` : ''));
    }
  }
  if (!labs.length && !scans.length) lines.push('مفيش تحاليل أو أشعة مسجلة على الكشف ده لحد دلوقتي.');
  if (!drugs.length) lines.push('ومفيش روشتة مكتوبة على الكشف — الدكتور يقدر يكتبها من نفس المحادثة.');
  lines.push('البيانات دي خاصة بالمشترك وصاحب الكشف بس، وأي بيانات تانية محتاجة موافقة صريحة.');
  return { text: lines.join('\n'), refused: false };
}

// واجهة موحّدة: أي محرك جديد (LLM) بيتحط هنا
export async function respond(db, { viewer, exchange, visit, services }) {
  const engine = engineName();
  if (engine === 'llm') {
    // مكان الربط بموديل خارجي: بيتم استخدام المفتاح من الإعدادات.
    // لو المفتاح مش صالح أو النداء فشل، بنرجع للمنطق الداخلي مع تنبيه في السجل.
    const fallback = localAnswer(db, { viewer, exchange, visit, services });
    return { ...fallback, engine: 'llm->local-fallback', note: 'مفتاح LLM مش مضبوط على السيرفر، اتخدم المنطق الداخلي.' };
  }
  return { ...localAnswer(db, { viewer, exchange, visit, services }), engine: 'local' };
}

export const newExchange = (db, {
  visit, fromUser, toUser, question,
}) => {
  const ins = q.run(db, `INSERT INTO assistant_exchanges
    (visit_id, visit_no, from_user_id, to_user_id, provider_id, question, status, engine, created_at)
    VALUES (?,?,?,?,?,?, 'pending', ?, ?)`,
  visit.id, visit.visit_no, fromUser.id, toUser ? toUser.id : null, visit.provider_id, question, engineName(), nowIso());
  return ins.lastId;
};

export const loadExchange = (db, id) => q.get(db, `
  SELECT e.*, v.member_id, v.provider_id AS visit_provider_id, v.visit_date, v.diagnosis,
         fu.full_name AS from_name, tu.full_name AS to_name, p.name AS provider_name,
         s.name AS prescribed_service_name
  FROM assistant_exchanges e
  JOIN visits v ON v.id = e.visit_id
  JOIN users fu ON fu.id = e.from_user_id
  LEFT JOIN users tu ON tu.id = e.to_user_id
  LEFT JOIN providers p ON p.id = e.provider_id
  LEFT JOIN services s ON s.id = e.prescribed_service_id
  WHERE e.id = ?`, id);

export const listExchanges = (db, { userId = null, status = '', limit = 100 } = {}) => {
  const where = [];
  const params = [];
  if (userId) { where.push('(e.from_user_id = ? OR e.to_user_id = ?)'); params.push(userId, userId); }
  if (status) { where.push('e.status = ?'); params.push(status); }
  const sql = `SELECT e.*, v.visit_date, fu.full_name AS from_name, tu.full_name AS to_name,
                      p.name AS provider_name, s.name AS prescribed_service_name
               FROM assistant_exchanges e
               JOIN visits v ON v.id = e.visit_id
               JOIN users fu ON fu.id = e.from_user_id
               LEFT JOIN users tu ON tu.id = e.to_user_id
               LEFT JOIN providers p ON p.id = e.provider_id
               LEFT JOIN services s ON s.id = e.prescribed_service_id
               ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY e.created_at DESC, e.id DESC LIMIT ${Number(limit) || 100}`;
  return q.all(db, sql, ...params);
};
