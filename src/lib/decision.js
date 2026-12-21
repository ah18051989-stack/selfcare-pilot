// Approvals assistant: reads the request alongside active pre-approvals, the service price on the
// provider price list and the history of similar requests, then gives a one-line decision suggestion with reasons.
// The final decision is always the human's — this function never changes any data.
import { q } from '../db/index.js';
import { copayBpsForService } from './program-limits.js';
import { computeClaim, formatEGP, formatPct } from './money.js';
import { copayForClaim, adminFeeForClaim } from './claim-inputs.js';
import { effectivePrice, PRICE_SOURCE_LABEL } from './pricing.js';
import { authState, authStateLabel } from './preauth.js';

export const ADVICE = {
  approve: { key: 'approve', label: 'Approve', tone: 'ok' },
  request_documents: { key: 'request_documents', label: 'Request documents', tone: 'warn' },
  review: { key: 'review', label: 'Manual review', tone: 'info' },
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

// Active member pre-approvals that cover this service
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
  pending: 'Under review',
  approved: 'Approved',
  rejected: 'Rejected',
  documents_requested: 'Documents requested',
};

// ===== Full decision brief =====
export function decisionBrief(db, requestId) {
  const request = loadRequest(db, requestId);
  if (!request) return null;

  const price = effectivePrice(db, request.provider_id, request.service_id, request.contract_price_piasters);
  const copayBps = copayForClaim(db, request.member_id, request.category);
  const fee = adminFeeForClaim(db, request.provider_id, request.admin_fee_bps);
  const estimate = computeClaim({
    invoicePiasters: request.estimated_amount_piasters,
    contractPricePiasters: request.request_price_piasters,
    patientShareBps: copayBps,
    patientShareCapPiasters: request.patient_share_cap_piasters,
    adminFeeBps: fee.bps,
    adminFeeBase: fee.base,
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

  // ===== Reasons: each one carries its source =====
  const reasons = [];
  if (usableAuth) {
    reasons.push({
      text: `The service is covered by active pre-approval ${usableAuth.auth_no}, valid until ${usableAuth.valid_to}, with ${usableAuth.remaining} of ${usableAuth.quantity_limit} uses remaining.`,
      source: `Pre-approval ${usableAuth.auth_no}`,
      tone: 'ok',
    });
  } else if (request.requires_preapproval) {
    reasons.push({
      text: 'The service needs a pre-approval, and this request is that approval request — no active pre-approval covers it.',
      source: 'Service rules',
      tone: 'info',
    });
  } else {
    reasons.push({
      text: 'The service needs no pre-approval, so the decision rests on price and share.',
      source: 'Service rules',
      tone: 'info',
    });
  }

  reasons.push({
    text: priceDelta === 0
      ? `The request price ${formatEGP(request.request_price_piasters)} matches the price in ${PRICE_SOURCE_LABEL[price.source]}.`
      : priceDelta > 0
        ? `The request price ${formatEGP(request.request_price_piasters)} is above the current price in ${PRICE_SOURCE_LABEL[price.source]} (${formatEGP(price.price)}) by ${formatEGP(priceDelta)}.`
        : `The request price ${formatEGP(request.request_price_piasters)} is below the current price in ${PRICE_SOURCE_LABEL[price.source]} (${formatEGP(price.price)}) by ${formatEGP(-priceDelta)}.`,
    source: PRICE_SOURCE_LABEL[price.source],
    tone: priceDelta === 0 ? 'ok' : priceDelta > 0 ? 'warn' : 'info',
  });

  if (estimatedDelta > 0) {
    reasons.push({
      text: `The estimated amount ${formatEGP(request.estimated_amount_piasters)} is above the list price by ${formatEGP(estimatedDelta)} — that difference is deducted at pricing as a contract discount and is not charged on the document.`,
      source: 'Share calculation',
      tone: 'info',
    });
  } else if (estimatedDelta < 0) {
    reasons.push({
      text: `The estimated amount ${formatEGP(request.estimated_amount_piasters)} is below the list price — the calculated amount will be the estimate itself.`,
      source: 'Share calculation',
      tone: 'info',
    });
  }

  reasons.push({
    text: limit === null
      ? 'No annual limit is set for this service.'
      : `The member has used ${usedThisYear} of ${limit} uses allowed per year for this service.`,
    source: limit === null ? 'Service rules' : 'Service annual limit',
    tone: overLimit ? 'bad' : 'ok',
  });

  reasons.push({
    text: `Estimated patient share ${formatEGP(estimate.patientShare)}${estimate.capped ? ' (capped at the share cap)' : ''}, and estimated net payable ${formatEGP(estimate.netPayable)}.`,
    source: `Share rate ${formatPct(copayBps)} (member program) and admin fee ${formatPct(fee.bps)} (provider contract)`,
    tone: 'info',
  });

  if (sameMemberService.length) {
    reasons.push({
      text: `The member's latest requests for the same service: ${sameMemberService.slice(0, 3)
        .map((r) => `${r.request_no} (${STATUS_LABEL[r.status] || r.status})`).join(', ')}.`,
      source: 'Request history',
      tone: 'info',
    });
  }

  if (Number(sameServiceProvider.total) > 1) {
    reasons.push({
      text: `This service at the same provider: ${Number(sameServiceProvider.approved || 0)} approved and ${Number(sameServiceProvider.rejected || 0)} rejected out of ${Number(sameServiceProvider.total)} requests.`,
      source: 'Request history',
      tone: 'info',
    });
  }

  if (pendingDocs.length) {
    reasons.push({
      text: `A document is still required on the request: ${pendingDocs.map((d) => d.title).join(', ')}.`,
      source: 'Documents',
      tone: 'warn',
    });
  } else if (acceptedDocs.length) {
    reasons.push({
      text: `Uploaded documents: ${acceptedDocs.slice(0, 3).map((d) => d.title).join(', ')}.`,
      source: 'Documents',
      tone: 'ok',
    });
  }

  if (duplicate) {
    reasons.push({
      text: `Another request for the same service exists for this member in the last 30 days: ${duplicate.request_no} (${STATUS_LABEL[duplicate.status] || duplicate.status}) on ${String(duplicate.created_at).slice(0, 10)}.`,
      source: 'Request history',
      tone: 'warn',
    });
  }

  // ===== The suggestion =====
  let verdict = 'approve';
  if (request.status === 'documents_requested' || pendingDocs.length) verdict = 'request_documents';
  else if (overLimit) verdict = 'review';
  else if (duplicate) verdict = 'review';
  else if (priceDelta > 0) verdict = 'review';

  const headline = {
    approve: 'Suggestion: approve — the request matches the rules and the price, and nothing is pending.',
    request_documents: 'Suggestion: request the documents first — the decision cannot be right without them.',
    review: 'Suggestion: review this yourself — one point needs your eye before deciding.',
  }[verdict];

  const nextStep = {
    approve: 'If you agree, choose "Approve" in the decision form below — a claim is created automatically in Claims.',
    request_documents: 'Name the required document in the reason field and choose "Request documents".',
    review: 'Look at the flagged reasons (amber or red) and decide.',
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

// The same suggestion in plain words — used in the assistant chat and on screen
export function adviceText(brief) {
  if (!brief) return 'I cannot find that request.';
  const lines = [];
  lines.push(`${brief.advice.headline}`);
  lines.push(`Request ${brief.request.request_no} — ${brief.service.name} at ${brief.request.provider_name}, for member ${brief.member.name}${brief.member.employee_no ? ` (${brief.member.employee_no})` : ''}.`);
  lines.push('What I based this on:');
  brief.reasons.forEach((r, i) => {
    lines.push(`${i + 1}) ${r.text} [source: ${r.source}]`);
  });
  lines.push(brief.advice.nextStep);
  lines.push('The final decision is yours — I only explain and suggest.');
  return lines.join('\n');
}
