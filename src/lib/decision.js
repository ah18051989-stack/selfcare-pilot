// مساعد الموافقات: بيقرا الطلب جنب الموافقات المسبقة السارية، وسعر الخدمة في قائمة
// مقدم الخدمة، وسجل الطلبات المشابهة، وبيطلّع اقتراح قرار في سطر + الأسباب اللي بنى عليها.
// القرار النهائي دايمًا للبني آدم — الدالة دي مبتغيّرش أي بيانات.
import { q } from '../db/index.js';
import { computeClaim, formatEGP, formatPct } from './money.js';
import { effectivePrice, PRICE_SOURCE_LABEL } from './pricing.js';
import { authState, authStateLabel } from './preauth.js';

export const ADVICE = {
  approve: { key: 'approve', label: 'موافقة', tone: 'ok' },
  request_documents: { key: 'request_documents', label: 'طلب مستندات', tone: 'warn' },
  review: { key: 'review', label: 'مراجعة يدوية', tone: 'info' },
};

const todayIso = () => new Date().toISOString().slice(0, 10);
const daysAgoIso = (days) => new Date(Date.now() - days * 86400000).toISOString();

const loadRequest = (db, rid) => q.get(db, `
  SELECT ar.*, ar.service_code AS svc_code, s.name AS service_name, s.code AS service_code, s.category,
         s.requires_preapproval, s.annual_limit_count,
         COALESCE(ar.unit_price_piasters, s.contract_price_piasters) AS request_price_piasters,
         s.contract_price_piasters, s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps,
         p.name AS provider_name, p.type AS provider_type,
         m.full_name AS member_name, m.employee_no,
         v.visit_no, v.visit_date
  FROM approval_requests ar
  JOIN services s ON s.id = ar.service_id
  JOIN providers p ON p.id = ar.provider_id
  JOIN users m ON m.id = ar.member_id
  LEFT JOIN visits v ON v.id = ar.visit_id
  WHERE ar.id = ?`, rid);

// الموافقات المسبقة السارية للمشترك اللي بتغطي الخدمة دي
function coveringAuths(db, { memberId, serviceId, providerId }) {
  const rows = q.all(db, `
    SELECT pa.*, ps.service_id
    FROM pre_authorizations pa
    JOIN pre_authorization_services ps ON ps.auth_id = pa.id
    WHERE pa.member_id = ? AND pa.status = 'active' AND ps.service_id = ?
    ORDER BY pa.valid_to ASC, pa.id ASC`, memberId, serviceId);
  return rows
    .map((a) => {
      const state = authState(a);
      return {
        ...a,
        state,
        stateLabel: authStateLabel(state),
        remaining: Math.max(0, Number(a.quantity_limit) - Number(a.quantity_used)),
        amountRemaining: a.amount_cap_piasters === null
          ? null : Math.max(0, Number(a.amount_cap_piasters) - Number(a.amount_used_piasters)),
        appliesHere: !a.provider_id || Number(a.provider_id) === Number(providerId),
      };
    })
    .filter((a) => a.state === 'active');
}

const STATUS_LABEL = {
  pending: 'قيد المراجعة',
  approved: 'تمت الموافقة',
  rejected: 'مرفوض',
  documents_requested: 'مطلوب مستندات',
};

// ===== الملخص الكامل للقرار =====
export function decisionBrief(db, requestId) {
  const request = loadRequest(db, requestId);
  if (!request) return null;

  const price = effectivePrice(db, request.provider_id, request.service_id, request.contract_price_piasters);
  const estimate = computeClaim({
    invoicePiasters: request.estimated_amount_piasters,
    contractPricePiasters: request.request_price_piasters,
    patientShareBps: request.patient_share_bps,
    patientShareCapPiasters: request.patient_share_cap_piasters,
    adminFeeBps: request.admin_fee_bps,
  });

  const auths = coveringAuths(db, {
    memberId: request.member_id, serviceId: request.service_id, providerId: request.provider_id,
  });
  const usableAuth = auths.find((a) => a.appliesHere && a.remaining > 0) || null;

  const year = String(new Date().getFullYear());
  const usedThisYear = Number(q.get(db, `SELECT COUNT(*) AS c FROM approval_requests
    WHERE member_id = ? AND service_id = ? AND status <> 'rejected' AND substr(created_at, 1, 4) = ?`,
  request.member_id, request.service_id, year)?.c || 0);
  const limit = request.annual_limit_count ? Number(request.annual_limit_count) : null;
  const overLimit = limit !== null && usedThisYear > limit;

  const sameMemberService = q.all(db, `
    SELECT ar.id, ar.request_no, ar.status, ar.estimated_amount_piasters, ar.created_at,
           ar.decision_reason, p.name AS provider_name
    FROM approval_requests ar
    JOIN providers p ON p.id = ar.provider_id
    WHERE ar.member_id = ? AND ar.service_id = ? AND ar.id <> ?
    ORDER BY ar.created_at DESC LIMIT 5`,
  request.member_id, request.service_id, request.id);

  const duplicate = sameMemberService.find((r) => ['pending', 'approved', 'documents_requested'].includes(r.status)
    && String(r.created_at) >= daysAgoIso(30));

  const sameServiceProvider = q.get(db, `
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
           SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
    FROM approval_requests WHERE service_id = ? AND provider_id = ?`,
  request.service_id, request.provider_id) || { total: 0, approved: 0, rejected: 0 };

  const docs = q.all(db, `SELECT id, title, doc_type, status FROM documents
                          WHERE entity_type = 'request' AND entity_id = ? ORDER BY id DESC`, request.id);
  const pendingDocs = docs.filter((d) => d.status === 'requested');
  const acceptedDocs = docs.filter((d) => d.status === 'accepted' || d.status === 'received');

  const priceDelta = Number(request.request_price_piasters) - Number(price.price);
  const estimatedDelta = Number(request.estimated_amount_piasters) - Number(request.request_price_piasters);

  // ===== بناء الأسباب: كل سبب جنبه مصدره =====
  const reasons = [];
  if (usableAuth) {
    reasons.push({
      text: `الخدمة مغطّاة بموافقة مسبقة سارية رقم ${usableAuth.auth_no}، سارية لحد ${usableAuth.valid_to}، ومتبقي فيها ${usableAuth.remaining} من ${usableAuth.quantity_limit} مرة.`,
      source: `الموافقة المسبقة ${usableAuth.auth_no}`,
      tone: 'ok',
    });
  } else if (request.requires_preapproval) {
    reasons.push({
      text: 'الخدمة محتاجة موافقة مسبقة، والطلب ده هو نفسه طلب الموافقة — مفيش موافقة مسبقة سارية بتغطيها.',
      source: 'قواعد الخدمة',
      tone: 'info',
    });
  } else {
    reasons.push({
      text: 'الخدمة مش محتاجة موافقة مسبقة، فالقرار عليها بيتوقف على السعر والتحمّل.',
      source: 'قواعد الخدمة',
      tone: 'info',
    });
  }

  reasons.push({
    text: priceDelta === 0
      ? `سعر الطلب ${formatEGP(request.request_price_piasters)} مطابق لسعر ${PRICE_SOURCE_LABEL[price.source]}.`
      : priceDelta > 0
        ? `سعر الطلب ${formatEGP(request.request_price_piasters)} أعلى من السعر الحالي في ${PRICE_SOURCE_LABEL[price.source]} (${formatEGP(price.price)}) بـ ${formatEGP(priceDelta)}.`
        : `سعر الطلب ${formatEGP(request.request_price_piasters)} أقل من السعر الحالي في ${PRICE_SOURCE_LABEL[price.source]} (${formatEGP(price.price)}) بـ ${formatEGP(-priceDelta)}.`,
    source: PRICE_SOURCE_LABEL[price.source],
    tone: priceDelta === 0 ? 'ok' : priceDelta > 0 ? 'warn' : 'info',
  });

  if (estimatedDelta > 0) {
    reasons.push({
      text: `المبلغ التقديري ${formatEGP(request.estimated_amount_piasters)} أعلى من سعر القائمة بـ ${formatEGP(estimatedDelta)} — الفرق ده بيتخصم وقت التسعير كخصم تعاقد، مش هيتحسب على الوثيقة.`,
      source: 'حساب التحمّل',
      tone: 'info',
    });
  } else if (estimatedDelta < 0) {
    reasons.push({
      text: `المبلغ التقديري ${formatEGP(request.estimated_amount_piasters)} أقل من سعر القائمة — المحتسب هيكون المبلغ التقديري نفسه.`,
      source: 'حساب التحمّل',
      tone: 'info',
    });
  }

  reasons.push({
    text: limit === null
      ? 'مفيش حد سنوي محدد للخدمة دي.'
      : `المشترك استخدم ${usedThisYear} من ${limit} مرة مسموحين سنويًا للخدمة دي.`,
    source: limit === null ? 'قواعد الخدمة' : 'الحد السنوي للخدمة',
    tone: overLimit ? 'bad' : 'ok',
  });

  reasons.push({
    text: `تحمّل المريض التقديري ${formatEGP(estimate.patientShare)}${estimate.capped ? ' (اتقصّ على سقف التحمل)' : ''}، وصافي الوثيقة التقديري ${formatEGP(estimate.netPayable)}.`,
    source: `نسبة التحمّل ${formatPct(request.patient_share_bps)} ومصاريف إدارية ${formatPct(request.admin_fee_bps)}`,
    tone: 'info',
  });

  if (sameMemberService.length) {
    reasons.push({
      text: `آخر طلبات المشترك على نفس الخدمة: ${sameMemberService.slice(0, 3)
        .map((r) => `${r.request_no} (${STATUS_LABEL[r.status] || r.status})`).join('، ')}.`,
      source: 'سجل الطلبات',
      tone: 'info',
    });
  }

  if (Number(sameServiceProvider.total) > 1) {
    reasons.push({
      text: `الخدمة دي عند نفس مقدم الخدمة: ${Number(sameServiceProvider.approved || 0)} موافقة و${Number(sameServiceProvider.rejected || 0)} رفض من ${Number(sameServiceProvider.total)} طلب.`,
      source: 'سجل الطلبات',
      tone: 'info',
    });
  }

  if (pendingDocs.length) {
    reasons.push({
      text: `فيه مستند لسه مطلوب على الطلب: ${pendingDocs.map((d) => d.title).join('، ')}.`,
      source: 'الوثائق',
      tone: 'warn',
    });
  } else if (acceptedDocs.length) {
    reasons.push({
      text: `المستندات المرفوعة: ${acceptedDocs.slice(0, 3).map((d) => d.title).join('، ')}.`,
      source: 'الوثائق',
      tone: 'ok',
    });
  }

  if (duplicate) {
    reasons.push({
      text: `فيه طلب تاني على نفس الخدمة للمشترك في آخر 30 يوم: ${duplicate.request_no} (${STATUS_LABEL[duplicate.status] || duplicate.status}) بتاريخ ${String(duplicate.created_at).slice(0, 10)}.`,
      source: 'سجل الطلبات',
      tone: 'warn',
    });
  }

  // ===== الاقتراح =====
  let verdict = 'approve';
  if (request.status === 'documents_requested' || pendingDocs.length) verdict = 'request_documents';
  else if (overLimit) verdict = 'review';
  else if (duplicate) verdict = 'review';
  else if (priceDelta > 0) verdict = 'review';

  const headline = {
    approve: 'الاقتراح: موافقة — الطلب متوافق مع القواعد والسعر، ومفيش حاجة معلّقة.',
    request_documents: 'الاقتراح: اطلب المستندات الأول — القرار مش هيكون صح من غيرها.',
    review: 'الاقتراح: راجع الطلب بنفسك — فيه نقطة محتاجة عينك قبل القرار.',
  }[verdict];

  const nextStep = {
    approve: 'لو متفق، اختار «موافقة» من فورم القرار تحت — هيتولّد مطالبة تلقائي في الكليمز.',
    request_documents: 'اكتب اسم المستند المطلوب في خانة السبب واختار «طلب مستندات».',
    review: 'بص على الأسباب المعلّمة (بالأصفر أو الأحمر) وقرّر.',
  }[verdict];

  return {
    request,
    member: { name: request.member_name, employee_no: request.employee_no },
    service: {
      name: request.service_name,
      code: request.service_code,
      category: request.category,
      requiresPreapproval: Boolean(request.requires_preapproval),
    },
    price: {
      amount: Number(price.price),
      source: price.source,
      sourceLabel: PRICE_SOURCE_LABEL[price.source],
      contract: Number(request.contract_price_piasters),
      requestPrice: Number(request.request_price_piasters),
      delta: priceDelta,
    },
    estimate,
    auths,
    usableAuth,
    usage: { used: usedThisYear, limit, overLimit },
    history: { sameMemberService, sameServiceProvider },
    docs: { all: docs, pending: pendingDocs, accepted: acceptedDocs },
    duplicate: duplicate || null,
    reasons,
    advice: {
      verdict,
      label: ADVICE[verdict].label,
      tone: ADVICE[verdict].tone,
      headline,
      nextStep,
    },
    generatedAt: todayIso(),
  };
}

// نفس الاقتراح بالكلام العادي — بيتكتب في محادثة المساعد وبيظهر في الشاشة
export function adviceText(brief) {
  if (!brief) return 'مش لاقي الطلب ده.';
  const lines = [];
  lines.push(`${brief.advice.headline}`);
  lines.push(`الطلب ${brief.request.request_no} — ${brief.service.name} عند ${brief.request.provider_name}، للمشترك ${brief.member.name}${brief.member.employee_no ? ` (${brief.member.employee_no})` : ''}.`);
  lines.push('الخطوات اللي بنيت عليها:');
  brief.reasons.forEach((r, i) => {
    lines.push(`${i + 1}) ${r.text} [المصدر: ${r.source}]`);
  });
  lines.push(brief.advice.nextStep);
  lines.push('القرار النهائي ليك — أنا بشرح وبقترح بس.');
  return lines.join('\n');
}
