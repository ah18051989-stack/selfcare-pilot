// Claims assistant: helps price a claim, shows the common rejection reasons for the same service
// at the same provider, and prepares the batch payment (who is ready, who is excluded and why).
// Like the approvals assistant: it suggests and shows sources, and never decides or changes anything itself.
import { q } from '../db/index.js';
import { computeClaim, formatEGP, formatPct } from './money.js';
import { effectivePrice, PRICE_SOURCE_LABEL } from './pricing.js';
import { copayForClaim, adminFeeForClaim } from './claim-inputs.js';

export const CLAIM_ADVICE = {
  enter: { key: 'enter', label: 'Invoice details needed', tone: 'info' },
  price: { key: 'price', label: 'Ready to price', tone: 'ok' },
  review: { key: 'review', label: 'Manual review', tone: 'warn' },
  closed: { key: 'closed', label: 'Already settled', tone: 'info' },
};

const STATUS_LABEL = {
  received: 'Awaiting pricing',
  calculated: 'Calculated',
  partially_paid: 'Partially paid',
  paid: 'Fully paid',
  rejected: 'Rejected',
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

// ===== Claim pricing suggestion =====
export function claimPricingBrief(db, claimId) {
  const claim = loadClaim(db, claimId);
  if (!claim) return null;

  const price = effectivePrice(db, claim.provider_id, claim.service_id, claim.contract_price_piasters);
  const unitPrice = claim.unit_price_piasters ? Number(claim.unit_price_piasters) : Number(price.price);
  const invoice = claim.invoice_amount_piasters ? Number(claim.invoice_amount_piasters) : null;
  // نفس مدخلات شاشة الحساب بالظبط: تحمّل البرنامج + عقد المقدم — مفيش حساب تاني
  const copayBps = copayForClaim(db, claim.member_id, claim.category);
  const fee = adminFeeForClaim(db, claim.provider_id, claim.admin_fee_bps);
  const estimate = invoice === null ? null : computeClaim({
    invoicePiasters: invoice,
    contractPricePiasters: unitPrice,
    patientShareBps: copayBps,
    patientShareCapPiasters: claim.patient_share_cap_piasters,
    adminFeeBps: fee.bps,
    adminFeeBase: fee.base,
  });

  // History of the same service at the same provider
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

  // Most frequent rejection reasons for the same service (all providers)
  const serviceRejections = q.all(db, `
    SELECT c.rejection_reason, p.name AS provider_name, c.claim_no, c.created_at
    FROM claims c JOIN providers p ON p.id = c.provider_id
    WHERE c.service_id = ? AND c.status = 'rejected' AND c.rejection_reason IS NOT NULL
    ORDER BY c.created_at DESC LIMIT 10`, claim.service_id);

  const reasons = [];
  reasons.push({
    text: `The service price at ${claim.provider_name} is ${formatEGP(price.price)} (${PRICE_SOURCE_LABEL[price.source]}), and the price saved on the claim is ${formatEGP(unitPrice)}.`,
    source: PRICE_SOURCE_LABEL[price.source],
    tone: 'info',
  });

  if (invoice === null) {
    reasons.push({
      text: 'No invoice number or amount is recorded on the claim yet, so net payable cannot be calculated before they are entered.',
      source: 'Claim data',
      tone: 'warn',
    });
  } else {
    const diff = invoice - unitPrice;
    reasons.push({
      text: diff === 0
        ? `The claimed amount ${formatEGP(invoice)} matches the service price, so there is no contract discount.`
        : diff > 0
          ? `The claimed amount ${formatEGP(invoice)} is above the service price by ${formatEGP(diff)} — that difference is deducted as a contract discount and is not charged on the document.`
          : `The claimed amount ${formatEGP(invoice)} is below the service price by ${formatEGP(-diff)} — the calculated amount will be the claimed amount itself.`,
      source: 'Calculation rule (lower of invoice or price)',
      tone: diff > 0 ? 'warn' : 'ok',
    });
    reasons.push({
      text: `Calculated ${formatEGP(estimate.billable)}, admin fee ${formatPct(claim.admin_fee_bps)} = ${formatEGP(estimate.adminFee)}, patient share ${formatEGP(estimate.patientShare)}${estimate.capped ? ' (capped at the share cap)' : ''}, and net payable ${formatEGP(estimate.netPayable)}.`,
      source: `Share rate ${formatPct(claim.patient_share_bps)}${claim.patient_share_cap_piasters === null ? '' : ` and cap ${formatEGP(claim.patient_share_cap_piasters)}`}`,
      tone: 'info',
    });
  }

  if (avgInvoice !== null) {
    reasons.push({
      text: `Average claimed amount for the same service at the same provider is ${formatEGP(avgInvoice)} across ${priced.length} earlier claims.`,
      source: 'Claim history',
      tone: 'info',
    });
  }

  if (rejections.length) {
    reasons.push({
      text: `${rejections.length} claim(s) were rejected before for the same service at the same provider. Latest reason: "${String(rejections[0].rejection_reason).slice(0, 160)}".`,
      source: 'Claim history',
      tone: 'warn',
    });
  } else if (sameProvider.length) {
    reasons.push({
      text: `No earlier rejection for the same service at the same provider (${sameProvider.length} earlier claims).`,
      source: 'Claim history',
      tone: 'ok',
    });
  }

  if (serviceRejections.length) {
    reasons.push({
      text: `The most common rejection reasons for this service across the platform: ${uniqReasons(serviceRejections).slice(0, 2).join(' | ')}.`,
      source: 'Claim history (all providers)',
      tone: 'info',
    });
  }

  if (claim.dispense_no) {
    reasons.push({
      text: `This claim comes from dispense ${claim.dispense_no}, and the price and share are calculated from the drug catalog automatically.`,
      source: 'Drug catalog',
      tone: 'info',
    });
  } else if (claim.visit_no) {
    reasons.push({
      text: `The claim comes from encounter ${claim.visit_no} and request ${claim.request_no}.`,
      source: 'Encounter',
      tone: 'info',
    });
  }

  // ===== The suggestion =====
  let verdict;
  if (!['received', 'calculated'].includes(claim.status)) verdict = 'closed';
  else if (invoice === null) verdict = 'enter';
  else if (rejections.length) verdict = 'review';
  else verdict = 'price';

  const headline = {
    enter: 'Suggestion: enter the invoice number and amount — pricing is then a single step.',
    price: invoice === null
      ? 'Suggestion: the claim is ready to price.'
      : `Suggestion: price at ${formatEGP(invoice)} — net payable ${formatEGP(estimate.netPayable)}.`,
    review: 'Suggestion: review this claim yourself — the same service was rejected before at the same provider.',
    closed: `The claim is ${STATUS_LABEL[claim.status] || claim.status} — nothing further to price.`,
  }[verdict];

  const nextStep = {
    enter: 'Enter the invoice number and amount in the pricing form below and press "Calculate".',
    price: 'Check the numbers in the pricing form below; after calculating you can record a partial or full payment.',
    review: 'Look at the rejection reasons above and compare them with the invoice before calculating.',
    closed: 'If a change is needed, that is done by the system administrator, not here.',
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

// ===== Batch payment preparation for a provider =====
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
    if (c.status === 'received') reason = 'Still awaiting pricing — no amount calculated';
    else if (c.status === 'rejected') reason = `Rejected${c.rejection_reason ? `: ${String(c.rejection_reason).slice(0, 120)}` : ''}`;
    else if (c.status === 'paid' || remaining <= 0) reason = 'Fully paid';
    else reason = `Unknown status (${c.status})`;
    excluded.push({ ...c, remaining: Math.max(0, remaining), reason });
  }

  const total = ready.reduce((s, c) => s + c.remaining, 0);
  const partial = ready.filter((c) => c.status === 'partially_paid');

  const reasons = [];
  reasons.push({
    text: ready.length
      ? `${ready.length} claim(s) ready to pay, totalling ${formatEGP(total)}${partial.length ? `, including ${partial.length} partially paid where only the remainder is settled.` : '.'}`
      : 'No claims are ready to pay for this provider right now.',
    source: 'Claim statuses',
    tone: ready.length ? 'ok' : 'warn',
  });
  if (excluded.length) {
    const counts = {};
    for (const e of excluded) counts[e.reason.split(':')[0]] = (counts[e.reason.split(':')[0]] || 0) + 1;
    reasons.push({
      text: `Excluded ${excluded.length} claim(s): ${Object.entries(counts).map(([k, v]) => `${k} (${v})`).join(', ')}.`,
      source: 'Claim statuses',
      tone: 'info',
    });
  }
  reasons.push({
    text: 'The payment records the remaining balance on each selected claim, and a claim becomes "fully paid" once the balance reaches zero.',
    source: 'Payment rule',
    tone: 'info',
  });

  const headline = ready.length
    ? `Suggestion: pay ${ready.length} claim(s) totalling ${formatEGP(total)} — and ${excluded.length} claim(s) excluded (reason in the table).`
    : 'Suggestion: no claims are ready to pay for this provider — everything is awaiting pricing, paid, or rejected.';

  return {
    provider,
    ready,
    excluded,
    total,
    reasons,
    advice: {
      verdict: ready.length ? 'ready' : 'none',
      label: ready.length ? 'Ready to pay' : 'Nothing ready',
      tone: ready.length ? 'ok' : 'info',
      headline,
      nextStep: ready.length
        ? 'Select the claims in the form below (all are ticked by default) and record the payment.'
        : 'Price the claims awaiting pricing first; they will appear here afterwards.',
    },
  };
}

// The same two suggestions in plain words — used in the assistant chat
export function pricingAdviceText(brief) {
  if (!brief) return 'I cannot find that claim.';
  const lines = [brief.advice.headline];
  lines.push(`Claim ${brief.claim.claim_no} — ${brief.claim.service_name} at ${brief.claim.provider_name}, for member ${brief.claim.member_name}, status: ${brief.statusLabel}.`);
  lines.push('What I based this on:');
  brief.reasons.forEach((r, i) => lines.push(`${i + 1}) ${r.text} [source: ${r.source}]`));
  lines.push(brief.advice.nextStep);
  lines.push('The decision and execution are yours — I only calculate and suggest.');
  return lines.join('\n');
}

export function batchAdviceText(brief) {
  if (!brief) return 'I cannot find that provider.';
  const lines = [brief.advice.headline];
  lines.push(`Provider: ${brief.provider.name}.`);
  if (brief.ready.length) {
    lines.push('Ready to pay:');
    brief.ready.forEach((c, i) => lines.push(`${i + 1}) ${c.claim_no} — ${c.service_name} — remaining ${formatEGP(c.remaining)}`));
  }
  if (brief.excluded.length) {
    lines.push('Excluded and why:');
    brief.excluded.slice(0, 8).forEach((c, i) => lines.push(`${i + 1}) ${c.claim_no} — ${c.reason}`));
    if (brief.excluded.length > 8) lines.push(`and ${brief.excluded.length - 8} more claim(s) excluded.`);
  }
  lines.push(`Ready total: ${formatEGP(brief.total)}.`);
  lines.push(brief.advice.nextStep);
  lines.push('Execution is yours — I only prepare the list.');
  return lines.join('\n');
}
