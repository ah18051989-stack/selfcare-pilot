// مساعد الكليمز: بيساعد في تسعير المطالبة، وبيورّي أسباب الرفض الشائعة على نفس الخدمة
// عند نفس مقدم الخدمة، وبيجهّز الدفعة المجمعة (مين جاهز ومين مستبعد وليه).
// زي مساعد الموافقات: بيقترح ويوضح المصادر، ومبيعملش أي قرار أو تعديل بنفسه.
import { q } from '../db/index.js';
import { computeClaim, formatEGP, formatPct } from './money.js';
import { effectivePrice, PRICE_SOURCE_LABEL } from './pricing.js';

export const CLAIM_ADVICE = {
  enter: { key: 'enter', label: 'محتاج بيانات الفاتورة', tone: 'info' },
  price: { key: 'price', label: 'جاهزة للتسعير', tone: 'ok' },
  review: { key: 'review', label: 'مراجعة يدوية', tone: 'warn' },
  closed: { key: 'closed', label: 'اتقررت خلاص', tone: 'info' },
};

const STATUS_LABEL = {
  received: 'بانتظار التسعير',
  calculated: 'محسوبة',
  partially_paid: 'مسددة جزئيًا',
  paid: 'مسددة بالكامل',
  rejected: 'مرفوضة',
};

const loadClaim = (db, claimId) => q.get(db, `
  SELECT c.*, s.name AS service_name, s.code AS service_code, s.category,
         s.contract_price_piasters, s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps,
         p.name AS provider_name, p.type AS provider_type,
         m.full_name AS member_name, m.employee_no,
         ar.request_no, ar.estimated_amount_piasters, ar.service_code AS svc_code, ar.pre_auth_id,
         v.visit_no, v.visit_date, cb.batch_no, ds.dispense_no, ds.id AS dispense_id
  FROM claims c
  JOIN services s ON s.id = c.service_id
  JOIN providers p ON p.id = c.provider_id
  JOIN users m ON m.id = c.member_id
  JOIN approval_requests ar ON ar.id = c.approval_request_id
  LEFT JOIN visits v ON v.id = ar.visit_id
  LEFT JOIN claim_batches cb ON cb.id = c.batch_id
  LEFT JOIN dispenses ds ON ds.claim_id = c.id
  WHERE c.id = ?`, claimId);

// ===== اقتراح تسعير مطالبة =====
export function claimPricingBrief(db, claimId) {
  const claim = loadClaim(db, claimId);
  if (!claim) return null;

  const price = effectivePrice(db, claim.provider_id, claim.service_id, claim.contract_price_piasters);
  const unitPrice = claim.unit_price_piasters ? Number(claim.unit_price_piasters) : Number(price.price);
  const invoice = claim.invoice_amount_piasters ? Number(claim.invoice_amount_piasters) : null;
  const estimate = invoice === null ? null : computeClaim({
    invoicePiasters: invoice,
    contractPricePiasters: unitPrice,
    patientShareBps: claim.patient_share_bps,
    patientShareCapPiasters: claim.patient_share_cap_piasters,
    adminFeeBps: claim.admin_fee_bps,
  });

  // سجل نفس الخدمة عند نفس مقدم الخدمة
  const sameProvider = q.all(db, `
    SELECT c.id, c.claim_no, c.status, c.invoice_amount_piasters, c.net_payable_piasters,
           c.rejection_reason, c.created_at, m.full_name AS member_name
    FROM claims c JOIN users m ON m.id = c.member_id
    WHERE c.service_id = ? AND c.provider_id = ? AND c.id <> ?
    ORDER BY c.created_at DESC LIMIT 20`, claim.service_id, claim.provider_id, claim.id);
  const rejections = sameProvider.filter((c) => c.status === 'rejected' && c.rejection_reason);
  const priced = sameProvider.filter((c) => c.invoice_amount_piasters);
  const avgInvoice = priced.length
    ? Math.round(priced.reduce((s, c) => s + Number(c.invoice_amount_piasters), 0) / priced.length)
    : null;

  // أسباب الرفض الأكثر تكرارًا على نفس الخدمة (كل مقدمي الخدمة)
  const serviceRejections = q.all(db, `
    SELECT c.rejection_reason, p.name AS provider_name, c.claim_no, c.created_at
    FROM claims c JOIN providers p ON p.id = c.provider_id
    WHERE c.service_id = ? AND c.status = 'rejected' AND c.rejection_reason IS NOT NULL
    ORDER BY c.created_at DESC LIMIT 10`, claim.service_id);

  const reasons = [];
  reasons.push({
    text: `سعر الخدمة عند ${claim.provider_name} هو ${formatEGP(price.price)} (${PRICE_SOURCE_LABEL[price.source]})، والسعر المحفوظ على المطالبة ${formatEGP(unitPrice)}.`,
    source: PRICE_SOURCE_LABEL[price.source],
    tone: 'info',
  });

  if (invoice === null) {
    reasons.push({
      text: 'لسه مفيش رقم فاتورة وقيمة مسجّلة على المطالبة، فمش ينفع أحسب صافي الوثيقة قبل ما تتكتب.',
      source: 'بيانات المطالبة',
      tone: 'warn',
    });
  } else {
    const diff = invoice - unitPrice;
    reasons.push({
      text: diff === 0
        ? `المبلغ المطالب به ${formatEGP(invoice)} مطابق لسعر الخدمة، فمفيش خصم تعاقد.`
        : diff > 0
          ? `المبلغ المطالب به ${formatEGP(invoice)} أعلى من سعر الخدمة بـ ${formatEGP(diff)} — الفرق ده بيتخصم كخصم تعاقد ومش بيتحسب على الوثيقة.`
          : `المبلغ المطالب به ${formatEGP(invoice)} أقل من سعر الخدمة بـ ${formatEGP(-diff)} — المحتسب هيكون المبلغ المطالب به نفسه.`,
      source: 'قاعدة المحتسب (أقل من الفاتورة أو السعر)',
      tone: diff > 0 ? 'warn' : 'ok',
    });
    reasons.push({
      text: `المحتسب ${formatEGP(estimate.billable)}، مصاريف إدارية ${formatPct(claim.admin_fee_bps)} = ${formatEGP(estimate.adminFee)}، تحمّل المريض ${formatEGP(estimate.patientShare)}${estimate.capped ? ' (اتقصّ على سقف التحمل)' : ''}، وصافي الوثيقة ${formatEGP(estimate.netPayable)}.`,
      source: `نسبة التحمّل ${formatPct(claim.patient_share_bps)}${claim.patient_share_cap_piasters === null ? '' : ` وسقف ${formatEGP(claim.patient_share_cap_piasters)}`}`,
      tone: 'info',
    });
  }

  if (avgInvoice !== null) {
    reasons.push({
      text: `متوسط المبالغ المطالب بها على نفس الخدمة عند نفس مقدم الخدمة ${formatEGP(avgInvoice)} من ${priced.length} مطالبة سابقة.`,
      source: 'سجل المطالبات',
      tone: 'info',
    });
  }

  if (rejections.length) {
    reasons.push({
      text: `فيه ${rejections.length} مطالبة مرفوضة سابقًا على نفس الخدمة عند نفس مقدم الخدمة. آخر سبب: «${String(rejections[0].rejection_reason).slice(0, 160)}».`,
      source: 'سجل المطالبات',
      tone: 'warn',
    });
  } else if (sameProvider.length) {
    reasons.push({
      text: `مفيش رفض سابق على نفس الخدمة عند نفس مقدم الخدمة (${sameProvider.length} مطالبة سابقة).`,
      source: 'سجل المطالبات',
      tone: 'ok',
    });
  }

  if (serviceRejections.length) {
    reasons.push({
      text: `أشهر أسباب الرفض على الخدمة دي في المنصة: ${uniqReasons(serviceRejections).slice(0, 2).join(' | ')}.`,
      source: 'سجل المطالبات (كل مقدمي الخدمة)',
      tone: 'info',
    });
  }

  if (claim.dispense_no) {
    reasons.push({
      text: `المطالبة دي ناتجة عن صرف أدوية ${claim.dispense_no}، والسعر والتحمّل بيتحسبوا من كتالوج الأدوية تلقائيًا.`,
      source: 'كتالوج الأدوية',
      tone: 'info',
    });
  } else if (claim.visit_no) {
    reasons.push({
      text: `المطالبة جاية من الكشف ${claim.visit_no} والطلب ${claim.request_no}.`,
      source: 'كشف إلكتروني',
      tone: 'info',
    });
  }

  // ===== الاقتراح =====
  let verdict;
  if (!['received', 'calculated'].includes(claim.status)) verdict = 'closed';
  else if (invoice === null) verdict = 'enter';
  else if (rejections.length) verdict = 'review';
  else verdict = 'price';

  const headline = {
    enter: 'الاقتراح: اكتب رقم الفاتورة وقيمتها — وبعدها التسعير خطوة واحدة.',
    price: invoice === null
      ? 'الاقتراح: المطالبة جاهزة للتسعير.'
      : `الاقتراح: سعّر بالمبلغ ${formatEGP(invoice)} — صافي الوثيقة ${formatEGP(estimate.netPayable)}.`,
    review: 'الاقتراح: راجع المطالبة بنفسك — نفس الخدمة اترفضت قبل كده عند نفس مقدم الخدمة.',
    closed: `المطالبة ${STATUS_LABEL[claim.status] || claim.status} — مفيش تسعير جديد عليها.`,
  }[verdict];

  const nextStep = {
    enter: 'اكتب رقم الفاتورة والمبلغ في فورم التسعير تحت واضغط «احسب».',
    price: 'راجع الأرقام في فورم التسعير تحت، وبعد الحساب تقدر تسجّل سداد جزئي أو كامل.',
    review: 'بص على أسباب الرفض اللي فوق وقارنها بالفاتورة قبل ما تحسب.',
    closed: 'لو محتاج تعديل، ده بيتعمل من مسؤول النظام مش من هنا.',
  }[verdict];

  return {
    claim,
    statusLabel: STATUS_LABEL[claim.status] || claim.status,
    price: {
      amount: Number(price.price),
      source: price.source,
      sourceLabel: PRICE_SOURCE_LABEL[price.source],
      unitPrice,
    },
    invoice,
    estimate,
    remaining: Math.max(0, Number(claim.net_payable_piasters || 0) - Number(claim.paid_piasters || 0)),
    history: { sameProvider, rejections, avgInvoice, pricedCount: priced.length, serviceRejections },
    reasons,
    advice: {
      verdict,
      label: CLAIM_ADVICE[verdict].label,
      tone: CLAIM_ADVICE[verdict].tone,
      headline,
      nextStep,
    },
  };
}

const uniqReasons = (rows) => [...new Set(rows.map((r) => `«${String(r.rejection_reason).slice(0, 90)}»`))];

// ===== اقتراح تجهيز الدفعة المجمعة لمقدم خدمة =====
export function providerBatchBrief(db, providerId) {
  const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
  if (!provider) return null;

  const claims = q.all(db, `
    SELECT c.*, s.name AS service_name, m.full_name AS member_name, ar.request_no, v.visit_no
    FROM claims c
    JOIN services s ON s.id = c.service_id
    JOIN users m ON m.id = c.member_id
    JOIN approval_requests ar ON ar.id = c.approval_request_id
    LEFT JOIN visits v ON v.id = ar.visit_id
    WHERE c.provider_id = ?
    ORDER BY c.created_at DESC, c.id DESC`, providerId);

  const ready = [];
  const excluded = [];
  for (const c of claims) {
    const remaining = Number(c.net_payable_piasters) - Number(c.paid_piasters);
    if (['calculated', 'partially_paid'].includes(c.status) && remaining > 0) {
      ready.push({ ...c, remaining });
      continue;
    }
    let reason;
    if (c.status === 'received') reason = 'لسه بانتظار التسعير — مفيش مبلغ محسوب';
    else if (c.status === 'rejected') reason = `مرفوضة${c.rejection_reason ? `: ${String(c.rejection_reason).slice(0, 120)}` : ''}`;
    else if (c.status === 'paid' || remaining <= 0) reason = 'مسددة بالكامل';
    else reason = `حالة غير معروفة (${c.status})`;
    excluded.push({ ...c, remaining: Math.max(0, remaining), reason });
  }

  const total = ready.reduce((s, c) => s + c.remaining, 0);
  const partial = ready.filter((c) => c.status === 'partially_paid');

  const reasons = [];
  reasons.push({
    text: ready.length
      ? `${ready.length} مطالبة جاهزة للسداد بإجمالي ${formatEGP(total)}${partial.length ? `، منها ${partial.length} مسددة جزئيًا وهيتسدد المتبقي بس.` : '.'}`
      : 'مفيش مطالبات جاهزة للسداد لمقدم الخدمة ده دلوقتي.',
    source: 'حالات المطالبات',
    tone: ready.length ? 'ok' : 'warn',
  });
  if (excluded.length) {
    const counts = {};
    for (const e of excluded) counts[e.reason.split(':')[0]] = (counts[e.reason.split(':')[0]] || 0) + 1;
    reasons.push({
      text: `مستبعد ${excluded.length} مطالبة: ${Object.entries(counts).map(([k, v]) => `${k} (${v})`).join('، ')}.`,
      source: 'حالات المطالبات',
      tone: 'info',
    });
  }
  reasons.push({
    text: 'الدفعة بتسجّل المتبقي على كل مطالبة مختارة، والمطالبة بتتحول «مسددة بالكامل» لما المتبقي يخلص.',
    source: 'قاعدة السداد',
    tone: 'info',
  });

  const headline = ready.length
    ? `الاقتراح: سدّد ${ready.length} مطالبة بإجمالي ${formatEGP(total)} — و${excluded.length} مطالبة مستبعدة (السبب في الجدول).`
    : 'الاقتراح: مفيش مطالبات جاهزة للسداد لمقدم الخدمة ده — كله لسه بانتظار تسعير أو مسدّد أو مرفوض.';

  return {
    provider,
    ready,
    excluded,
    total,
    reasons,
    advice: {
      verdict: ready.length ? 'ready' : 'none',
      label: ready.length ? 'جاهزة للدفع' : 'مفيش جاهز',
      tone: ready.length ? 'ok' : 'info',
      headline,
      nextStep: ready.length
        ? 'اختار المطالبات من الفورم تحت (كلهم محددين افتراضيًا) وسجّل الدفعة.'
        : 'سعّر المطالبات اللي بانتظار التسعير الأول، وبعدها هتظهر هنا.',
    },
  };
}

// نفس الاقتراحين بالكلام العادي — بيتكتبوا في محادثة المساعد
export function pricingAdviceText(brief) {
  if (!brief) return 'مش لاقي المطالبة دي.';
  const lines = [brief.advice.headline];
  lines.push(`المطالبة ${brief.claim.claim_no} — ${brief.claim.service_name} عند ${brief.claim.provider_name}، للمشترك ${brief.claim.member_name}، الحالة: ${brief.statusLabel}.`);
  lines.push('الخطوات اللي بنيت عليها:');
  brief.reasons.forEach((r, i) => lines.push(`${i + 1}) ${r.text} [المصدر: ${r.source}]`));
  lines.push(brief.advice.nextStep);
  lines.push('القرار والتنفيذ ليك — أنا بحسب وأقترح بس.');
  return lines.join('\n');
}

export function batchAdviceText(brief) {
  if (!brief) return 'مش لاقي مقدم الخدمة ده.';
  const lines = [brief.advice.headline];
  lines.push(`مقدم الخدمة: ${brief.provider.name}.`);
  if (brief.ready.length) {
    lines.push('جاهز للسداد:');
    brief.ready.forEach((c, i) => lines.push(`${i + 1}) ${c.claim_no} — ${c.service_name} — المتبقي ${formatEGP(c.remaining)}`));
  }
  if (brief.excluded.length) {
    lines.push('مستبعد وليه:');
    brief.excluded.slice(0, 8).forEach((c, i) => lines.push(`${i + 1}) ${c.claim_no} — ${c.reason}`));
    if (brief.excluded.length > 8) lines.push(`و${brief.excluded.length - 8} مطالبة كمان مستبعدة.`);
  }
  lines.push(`الإجمالي الجاهز: ${formatEGP(brief.total)}.`);
  lines.push(brief.advice.nextStep);
  lines.push('التنفيذ ليك — أنا بجهّز القائمة بس.');
  return lines.join('\n');
}
