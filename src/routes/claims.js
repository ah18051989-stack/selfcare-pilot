import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { getIcd10 } from '../db/icd10.js';
import { refreshProviderBalance } from '../lib/balances.js';
import { notify, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, computeClaim, formatEGP } from '../lib/money.js';
import { text, id, oneOf, HttpError } from '../lib/validate.js';
import { docsFor } from './documents.js';
import { claimPricingBrief } from '../lib/claims-advice.js';
import { DEDUCTION_CATEGORIES, DEDUCTION_KEYS, DEDUCTION_STATUS, deductionsFor, deductionTotals, refreshBatchDeductions } from '../lib/deductions.js';
import { openDue, refreshBatchTotals, unconfirmedClaims } from '../lib/settlement.js';
import { copayBpsForService } from '../lib/program-limits.js';
import { adminFeeForClaim } from '../lib/claim-inputs.js';
import { entityEvents, lifecycleDates, lastPaymentOf } from '../lib/timeline.js';

const STATUS_LABEL = {
  received: 'Received (awaiting pricing)',
  calculated: 'Calculated',
  partially_paid: 'Partially paid',
  paid: 'Fully paid',
  rejected: 'Rejected',
};

const METHODS = { bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash' };

const loadClaim = (db, cid) => q.get(db, `
  SELECT c.*, s.name AS service_name, s.code AS service_code, s.category AS category,
         s.contract_price_piasters AS contract_price_piasters,
         c.unit_price_piasters AS provider_price_piasters,
         s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps,
         p.name AS provider_name, p.type AS provider_type,
         m.full_name AS member_name, m.email AS member_email, m.employee_no,
         ar.request_no, ar.medical_recommendation, ar.estimated_amount_piasters,
         ar.service_code AS svc_code, ar.visit_id, ar.diagnosis_code AS diagnosis_code,
         v.visit_no, v.visit_date,
         cb.batch_no,
         ds.id AS dispense_id, ds.dispense_no,
         cu.full_name AS calculated_by_name
  FROM claims c
  JOIN services s ON s.id = c.service_id
  JOIN providers p ON p.id = c.provider_id
  JOIN users m ON m.id = c.member_id
  JOIN approval_requests ar ON ar.id = c.approval_request_id
  LEFT JOIN visits v ON v.id = ar.visit_id
  LEFT JOIN claim_batches cb ON cb.id = c.batch_id
  LEFT JOIN dispenses ds ON ds.claim_id = c.id
  LEFT JOIN users cu ON cu.id = c.calculated_by
  WHERE c.id = ?`, cid);

export default function claimsRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requireRole('claims', 'admin'));
  r.use(requirePerm('claims', 'view'));

  // ===== الكليمز بتعرض المطالبات المجمعة بس (اللي مقدم الخدمة بعتها في باتش) =====
  // الطلبات اللي لسه متقفلتش أو مش مربوطة بمطالبة مجمعة مابتظهرش هنا خالص.
  r.get('/', (req, res) => {
    const allowed = ['all', 'procedural', 'medical', 'financial', 'closed', 'paid'];
    const tab = allowed.includes(String(req.query.tab)) ? String(req.query.tab) : 'all';
    const rows = q.all(db, `
      SELECT cb.*, p.name AS provider_name, u.full_name AS sent_by_name,
             COALESCE(a.invoice_count, 0) AS invoice_count,
             COALESCE(a.gross_piasters, 0) AS gross_piasters,
             COALESCE(a.copay_piasters, 0) AS copay_piasters,
             COALESCE(a.discount_piasters, 0) AS discount_piasters,
             COALESCE(a.net_piasters, 0) AS net_piasters,
             COALESCE(a.prefee_piasters, 0) AS prefee_piasters,
             COALESCE(a.paid_piasters, 0) AS paid_piasters
      FROM claim_batches cb
      JOIN providers p ON p.id = cb.provider_id
      LEFT JOIN users u ON u.id = cb.created_by
      LEFT JOIN (SELECT batch_id,
                        COUNT(*) AS invoice_count,
                        SUM(COALESCE(invoice_amount_piasters, unit_price_piasters, billable_piasters, 0)) AS gross_piasters,
                        SUM(COALESCE(patient_share_piasters, 0)) AS copay_piasters,
                        SUM(COALESCE(discount_piasters, 0)) AS discount_piasters,
                        SUM(COALESCE(net_payable_piasters, 0)) AS net_piasters,
                        SUM(COALESCE(net_payable_piasters, 0) + COALESCE(admin_fee_piasters, 0)) AS prefee_piasters,
                        SUM(COALESCE(paid_piasters, 0)) AS paid_piasters
                 FROM claims WHERE batch_id IS NOT NULL GROUP BY batch_id) a ON a.batch_id = cb.id
      WHERE cb.period_year IS NULL
      ORDER BY cb.created_at DESC, cb.id DESC
      LIMIT 200`);
    const withStage = rows.map((row) => ({ ...row, stage: batchStage(row) }));
    const list = tab === 'all' ? withStage : withStage.filter((row) => row.stage === tab);
    const countOf = (stage) => withStage.filter((row) => row.stage === stage).length;
    const totals = {
      procedural: countOf('procedural'),
      medical: countOf('medical'),
      financial: countOf('financial'),
      closed: countOf('closed'),
      paid: countOf('paid'),
      outstanding: withStage.reduce((sum, row) => sum + Math.max(0, Number(row.net_piasters) - Number(row.paid_piasters)), 0),
    };
    res.render('claims/list', { title: 'Claims', rows: list, tab, totals });
  });

  // ===== المطالبة المجمعة: سطر واحد بأرقامها + الخدمات اللي جواها + مراحل المراجعة =====
  r.get('/batch/:id', (req, res) => {
    const bid = id(req.params.id, { field: 'consolidated claim' });
    const batch = loadBatch(db, bid);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    const claims = q.all(db, `
      SELECT c.*, s.name AS service_name, s.name_ar AS service_name_ar, s.code AS service_code, m.full_name AS member_name,
             ar.request_no, ar.service_code, v.visit_no
      FROM claims c
      JOIN services s ON s.id = c.service_id
      JOIN users m ON m.id = c.member_id
      JOIN approval_requests ar ON ar.id = c.approval_request_id
      LEFT JOIN visits v ON v.id = ar.visit_id
      WHERE c.batch_id = ?
      ORDER BY c.batch_position, c.id`, bid);
    const deductions = deductionsFor(db, bid);
    const due = q.get(db, 'SELECT * FROM settlement_dues WHERE batch_id = ?', bid);
    const providerNotices = q.all(db, `SELECT * FROM deduction_notices WHERE batch_id = ? ORDER BY id DESC`, bid);
    const waitingConfirm = unconfirmedClaims(db, bid);
    res.render('claims/batch', {
      title: batch.batch_no, batch, claims, deductions, due, providerNotices, waitingConfirm, deductionTotals: deductionTotals(deductions),
      deductionCategories: DEDUCTION_CATEGORIES, deductionStatus: DEDUCTION_STATUS,
      stage: batchStage(batch), totals: batchTotals(claims),
      stageActors: {
        procedural: q.get(db, 'SELECT full_name FROM users WHERE id = ?', batch.procedural_reviewed_by || 0),
        medical: q.get(db, 'SELECT full_name FROM users WHERE id = ?', batch.medical_reviewed_by || 0),
        financial: q.get(db, 'SELECT full_name FROM users WHERE id = ?', batch.financial_reviewed_by || 0),
      },
      STATUS_LABEL,
    });
  });

  // ===== الكليمز بتحط استقطاع على فاتورة جوه المطالبة المجمعة =====
  r.post('/batch/:id/deductions', requirePerm('claims', 'edit'), (req, res) => {
    const bid = id(req.params.id, { field: 'consolidated claim' });
    const batch = loadBatch(db, bid);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    if (String(batch.status) === 'paid' || String(batch.status) === 'settled') {
      throw new HttpError(409, 'This consolidated claim is finally closed.');
    }
    const claimId = id(req.body.claim_id, { field: 'invoice' });
    const claim = q.get(db, 'SELECT * FROM claims WHERE id = ? AND batch_id = ?', claimId, bid);
    if (!claim) throw new HttpError(404, 'That invoice is not part of this consolidated claim.');
    const category = oneOf(req.body.category, DEDUCTION_KEYS, { field: 'deduction type' });
    const amount = parseAmountToPiasters(req.body.amount);
    if (!amount || amount <= 0) throw new HttpError(400, 'The deduction amount is not valid.');
    if (amount > Number(claim.net_payable_piasters || 0)) {
      throw new HttpError(400, 'The deduction is larger than the invoice net amount.');
    }
    const reason = text(req.body.reason, { field: 'deduction reason', min: 3, max: 500 });
    const at = nowIso();
    const needsResponse = Boolean(DEDUCTION_CATEGORIES[category].needsResponse);
    tx(db, () => {
      q.run(db, `INSERT INTO claim_deductions (batch_id, claim_id, provider_id, category, amount_piasters, reason, status, created_by, created_at)
                 VALUES (?,?,?,?,?,?,?,?,?)`,
      bid, claimId, batch.provider_id, category, amount, reason, needsResponse ? 'with_provider' : 'upheld', req.user.id, at);
      refreshBatchDeductions(db, bid, at);
      refreshProviderBalance(db, batch.provider_id, { actorId: req.user.id, reason: 'deduction-added' });
      audit(db, req.user.id, 'claim.deduction_added', 'claim_batch', bid, { claim_no: claim.claim_no, category, amount });
      if (needsResponse) {
        notifyProvider(db, batch.provider_id, {
          title: `استقطاع على المطالبة ${batch.batch_no}`,
          body: `${DEDUCTION_CATEGORIES[category].labelAr} بمبلغ ${formatEGP(amount)} على الفاتورة ${claim.invoice_no || claim.claim_no}. راجع أسباب الاستقطاع ورد.`,
          link: `/batches/${bid}`,
        });
      }
    });
    setFlash(db, req, msgFor(req)('Deduction of {amount} EGP recorded on {no}.', { amount: formatEGP(amount), no: claim.invoice_no || claim.claim_no }));
    res.redirect(303, `/claims/batch/${bid}`);
  });

  // ===== قرار الكليمز في استقطاع: تأكيد، رد بالكامل، أو رد جزء =====
  r.post('/batch/:id/deductions/:did/decide', requirePerm('claims', 'edit'), (req, res) => {
    const bid = id(req.params.id, { field: 'consolidated claim' });
    const did = id(req.params.did, { field: 'deduction' });
    const row = q.get(db, 'SELECT * FROM claim_deductions WHERE id = ? AND batch_id = ?', did, bid);
    if (!row) throw new HttpError(404, 'Deduction not found.');
    if (row.status === 'upheld' || row.status === 'refunded' || row.status === 'partially_refunded') {
      throw new HttpError(409, 'This deduction already has a final decision.');
    }
    const decision = oneOf(req.body.decision, ['uphold', 'refund', 'partial'], { field: 'decision' });
    const note = String(req.body.note || '').trim().slice(0, 500) || null;
    let refund = 0;
    if (decision === 'refund') refund = Number(row.amount_piasters);
    if (decision === 'partial') {
      refund = parseAmountToPiasters(req.body.refund_amount);
      if (!refund || refund <= 0 || refund >= Number(row.amount_piasters)) {
        throw new HttpError(400, 'A partial refund must be more than zero and less than the deduction.');
      }
    }
    const at = nowIso();
    const status = decision === 'uphold' ? 'upheld' : decision === 'refund' ? 'refunded' : 'partially_refunded';
    tx(db, () => {
      q.run(db, `UPDATE claim_deductions SET status = ?, claims_decision = ?, refund_piasters = ?, claims_note = ?, claims_decided_by = ?, claims_decided_at = ? WHERE id = ?`,
        status, decision, refund, note, req.user.id, at, did);
      refreshBatchDeductions(db, bid, at);
      audit(db, req.user.id, 'claim.deduction_decided', 'claim_deduction', did, { decision, refund });
      const batch = q.get(db, 'SELECT provider_id, batch_no FROM claim_batches WHERE id = ?', bid);
      refreshProviderBalance(db, batch.provider_id, { actorId: req.user.id, reason: 'deduction-decided' });
      notifyProvider(db, batch.provider_id, {
        title: `قرار الكليمز في استقطاع ${batch.batch_no}`,
        body: decision === 'uphold' ? 'الاستقطاع اتأكد واتعمل إشعار خصم.'
          : decision === 'refund' ? `الاستقطاع اترد بالكامل (${formatEGP(refund)}).`
            : `اترد جزء من الاستقطاع (${formatEGP(refund)}) والباقي إشعار خصم.`,
        link: `/batches/${bid}`,
      });
    });
    setFlash(db, req, msgFor(req)('Decision recorded on the deduction.'));
    res.redirect(303, `/claims/batch/${bid}`);
  });

  // المراحل: إجرائية ← طبية ← مالية ← قفل. القفل بيمنع أي تعديل بعد كده.
  r.post('/batch/:id/stage', requirePerm('claims', 'edit'), (req, res) => {
    const bid = id(req.params.id, { field: 'consolidated claim' });
    const batch = loadBatch(db, bid);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    const stage = oneOf(req.body.stage, ['medical', 'financial', 'closed'], { field: 'stage' });
    const current = batchStage(batch);
    const expected = { medical: 'procedural', financial: 'medical', closed: 'financial' };
    if (current !== expected[stage]) {
      throw new HttpError(409, `This consolidated claim is at ${current}, not ${expected[stage]}.`);
    }
    // مفيش قفل قرار ولا تحويل للسداد وفي الخدمة مطالبة لسه مستنية تأكيد المشترك
    if (stage === 'closed') {
      const waiting = unconfirmedClaims(db, bid);
      if (waiting.length) {
        throw new HttpError(409, `لا يمكن قفل المطالبة المجمعة: ${waiting.length} خدمة لسه مستنية تأكيد المشترك (${waiting.map((w) => w.claim_no).join(' · ')}).`);
      }
    }
    const at = nowIso();
    tx(db, () => {
      if (stage === 'medical') {
        q.run(db, `UPDATE claim_batches SET status = 'medical', procedural_reviewed_by = ?, procedural_reviewed_at = ?, updated_at = ? WHERE id = ?`,
          req.user.id, at, at, bid);
      } else if (stage === 'financial') {
        q.run(db, `UPDATE claim_batches SET status = 'financial', medical_reviewed_by = ?, medical_reviewed_at = ?, updated_at = ? WHERE id = ?`,
          req.user.id, at, at, bid);
      } else {
        q.run(db, `UPDATE claim_batches SET status = 'closed', financial_reviewed_by = ?, financial_reviewed_at = ?, closed_by = ?, closed_at = ?, under_payment_at = ?, updated_at = ? WHERE id = ?`,
          req.user.id, at, req.user.id, at, at, at, bid);
        // القرار خلص: الباتش بيتحول للسداد لوحده بمستحق وتاريخ استحقاق
        refreshBatchTotals(db, bid);
        openDue(db, bid, req.user.id);
        const provider = q.get(db, 'SELECT provider_id FROM claim_batches WHERE id = ?', bid);
        if (provider) {
          notifyProvider(db, provider.provider_id, {
            title: `المطالبة المجمعة ${batch.batch_no} تحت السداد`,
            body: 'خلصت المراجعة المالية واتقفلت، والمطالبة بقت تحت السداد.',
            link: `/batches/${bid}`,
          });
        }
      }
      audit(db, req.user.id, `claim_batch.${stage}`, 'claim_batch', bid, { batch_no: batch.batch_no });
    });
    setFlash(db, req, msgFor(req)('Consolidated claim {no} moved to {stage}.', { no: batch.batch_no, stage }));
    res.redirect(303, `/claims/batch/${bid}`);
  });

  r.get('/:id', (req, res) => {
    const cid = id(req.params.id, { field: 'claim' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'Claim not found.');
    const payments = q.all(db, `
      SELECT pm.*, u.full_name AS by_name FROM payments pm
      JOIN users u ON u.id = pm.created_by
      WHERE pm.claim_id = ? ORDER BY pm.created_at DESC, pm.id DESC`, cid);
    const remaining = Math.max(0, Number(claim.net_payable_piasters) - Number(claim.paid_piasters));
    const diagnosisItem = claim.diagnosis_code ? getIcd10(db, claim.diagnosis_code) : null;
    res.render('claims/detail', {
      title: claim.claim_no, claim, payments, remaining, STATUS_LABEL, METHODS, diagnosisItem,
      brief: claimPricingBrief(db, cid),
      dates: (() => {
        const pay = lastPaymentOf(db, cid);
        // تاريخ الخدمة على المطالبة = تاريخ الزيارة المرتبطة بالطلب (لو موجود)
        const visit = q.get(db, `SELECT v.visit_date FROM approval_requests r JOIN visits v ON v.id = r.visit_id
                                WHERE r.id = ?`, claim.approval_request_id);
        return lifecycleDates(db, 'claim', {
          ...claim, visit_date: visit ? visit.visit_date : null,
          last_payment_at: pay ? pay.at : null, last_payment_by: pay ? pay.by : null,
        });
      })(),
      events: entityEvents(db, 'claim', cid),
      docs: docsFor(db, 'claim', cid),
      docEntity: { type: 'claim', id: cid, back: `/claims/${cid}` },
      canUpload: true, canRequest: true, canReview: true,
    });
  });

  r.post('/:id/calculate', requirePerm('claims', 'edit'), (req, res) => {
    const cid = id(req.params.id, { field: 'claim' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'Claim not found.');
    assertBatchOpen(db, claim);
    if (!['received', 'calculated'].includes(claim.status) || Number(claim.paid_piasters) > 0) {
      throw new HttpError(409, 'A claim with payments or closed cannot be recalculated.');
    }
    const invoiceNo = text(req.body.invoice_no, { field: 'invoice number', max: 60 });
    const invoiceAmount = parseAmountToPiasters(req.body.invoice_amount);
    if (!invoiceAmount) throw new HttpError(400, 'The invoice amount is not valid (for example 1200 or 1200.50).');

    // مفيش تحمّل إضافي على المشترك: التحمّل من البرنامج بس
    const loadingBps = 0;
    // نسبة المصاريف وقاعدتها من عقد مقدم الخدمة نفسه — مصدر واحد للمطالبة والتسوية والإشعارات
    const fee = adminFeeForClaim(db, claim.provider_id, claim.admin_fee_bps);
    const adminFeeBps = fee.bps;
    const adminFeeBase = fee.base;
    // نسبة التحمّل من برنامج المشترك (مصدر واحد)، مش من رقم على الخدمة
    const programCopayBps = copayBpsForService(db, claim.member_id, { category: claim.category });
    const calc = computeClaim({
      invoicePiasters: invoiceAmount,
      contractPricePiasters: claim.contract_price_piasters,
      patientShareBps: programCopayBps,
      patientShareCapPiasters: claim.patient_share_cap_piasters,
      adminFeeBps,
      adminFeeBase,
      loadingBps,
    });

    tx(db, () => {
      q.run(db, `UPDATE claims SET invoice_no = ?, invoice_amount_piasters = ?, billable_piasters = ?,
                   discount_piasters = ?, admin_fee_piasters = ?, patient_share_piasters = ?,
                   net_payable_piasters = ?, status = 'calculated', calculated_by = ?, calculated_at = ?, updated_at = ?
                 WHERE id = ?`,
      invoiceNo, invoiceAmount, calc.billable, calc.discount, calc.adminFee,
      calc.patientShare, calc.netPayable, req.user.id, nowIso(), nowIso(), cid);
      refreshProviderBalance(db, claim.provider_id, { actorId: req.user.id, reason: 'claim-calculated' });
      audit(db, req.user.id, 'claim.calculated', 'claim', cid, { invoiceNo, invoiceAmount, ...calc });
      notifyProvider(db, claim.provider_id, {
        title: `Claim ${claim.claim_no} priced`,
        body: `Net payable to the provider is ${(calc.netPayable / 100).toFixed(2)} EGP after discount, admin fee and patient share.`,
        link: `/portal/claims/${cid}`,
      });
      notify(db, claim.member_id, {
        title: `Your claim ${claim.claim_no} was calculated`,
        body: `Invoice amount ${(invoiceAmount / 100).toFixed(2)} EGP, and net payable to the provider ${(calc.netPayable / 100).toFixed(2)} EGP. Your share is ${(calc.patientShare / 100).toFixed(2)} EGP.`,
        link: '/member/claims',
      });
    });

    setFlash(db, req, msgFor(req)('Claim {no} calculated: net payable {net} EGP, patient share {share} EGP.', { no: claim.claim_no, net: (calc.netPayable / 100).toFixed(2), share: (calc.patientShare / 100).toFixed(2) }));
    res.redirect(303, `/claims/${cid}`);
  });

  r.post('/:id/pay', requirePerm('claims', 'edit'), (req, res) => {
    const cid = id(req.params.id, { field: 'claim' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'Claim not found.');
    if (!['calculated', 'partially_paid'].includes(claim.status)) {
      throw new HttpError(409, 'The claim is not ready for payment (it must be priced first, and is not allowed after rejection or full payment).');
    }
    const remaining = Number(claim.net_payable_piasters) - Number(claim.paid_piasters);
    if (remaining <= 0) throw new HttpError(409, 'No remaining amount on this claim.');
    // مفيش سداد من غير رقم فاتورة مسجل على المطالبة
    if (!claim.invoice_no) {
      throw new HttpError(409, msgFor(req)('Claim {no} has no invoice number, so it cannot be paid.', { no: claim.claim_no }));
    }

    const mode = oneOf(req.body.mode, ['full', 'partial'], { field: 'payment type' });
    const method = oneOf(req.body.method, Object.keys(METHODS), { field: 'payment method' });
    const reference = String(req.body.reference || '').trim().slice(0, 100) || null;
    let amount = remaining;
    if (mode === 'partial') {
      amount = parseAmountToPiasters(req.body.amount);
      if (!amount) throw new HttpError(400, 'The partial payment amount is not valid.');
      if (amount > remaining) throw new HttpError(400, msgFor(req)('The amount is greater than the remainder ({amount} EGP).', { amount: (remaining / 100).toFixed(2) }));
    }

    tx(db, () => {
      q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, created_by, created_at)
                 VALUES (?,?,?,?,?,?,?)`,
      cid, amount, method, reference, mode === 'partial' ? 'Partial payment' : 'Full payment', req.user.id, nowIso());
      const paid = Number(claim.paid_piasters) + amount;
      const status = paid >= Number(claim.net_payable_piasters) ? 'paid' : 'partially_paid';
      q.run(db, 'UPDATE claims SET paid_piasters = ?, status = ?, updated_at = ? WHERE id = ?', paid, status, nowIso(), cid);
      refreshProviderBalance(db, claim.provider_id, { actorId: req.user.id, reason: 'claim-payment' });
      audit(db, req.user.id, 'claim.payment', 'claim', cid, { amount, method, mode, paid, status });
      notifyProvider(db, claim.provider_id, {
        title: `Payment on claim ${claim.claim_no}`,
        body: `A payment of ${(amount / 100).toFixed(2)} EGP was recorded (${METHODS[method]}).`,
        link: `/portal/claims/${cid}`,
      });
      notify(db, claim.member_id, {
        title: `Payment on your claim ${claim.claim_no}`,
        body: `A payment of ${(amount / 100).toFixed(2)} EGP was recorded (${METHODS[method]}). ${status === 'paid' ? 'The claim is fully paid.' : `Remaining ${(remaining / 100).toFixed(2)} EGP.`}`,
        link: '/member/claims',
      });
    });

    setFlash(db, req, msgFor(req)('Payment of {amount} EGP recorded on {no}.', { amount: (amount / 100).toFixed(2), no: claim.claim_no }));
    res.redirect(303, `/claims/${cid}`);
  });

  r.post('/:id/reject', requirePerm('claims', 'edit'), (req, res) => {
    const cid = id(req.params.id, { field: 'claim' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'Claim not found.');
    assertBatchOpen(db, claim);
    if (!['received', 'calculated'].includes(claim.status)) {
      throw new HttpError(409, 'A claim with payments cannot be rejected, or is already rejected.');
    }
    const reason = text(req.body.reason, { field: 'rejection reason', min: 3, max: 1000 });

    tx(db, () => {
      q.run(db, `UPDATE claims SET status = 'rejected', rejection_reason = ?, rejected_at = ?, rejected_by = ?, updated_at = ? WHERE id = ?`, reason, nowIso(), req.user.id, nowIso(), cid);
      refreshProviderBalance(db, claim.provider_id, { actorId: req.user.id, reason: 'claim-rejected' });
      audit(db, req.user.id, 'claim.rejected', 'claim', cid, { reason });
      notify(db, claim.member_id, {
        title: `Your claim ${claim.claim_no} was rejected`,
        body: reason,
        link: '/member/claims',
      });
    });

    setFlash(db, req, msgFor(req)('Claim {no} rejected.', { no: claim.claim_no }));
    res.redirect(303, `/claims/${cid}`);
  });

  return r;
}

// ===== المطالبة المجمعة: المرحلة والأرقام =====
export const BATCH_STAGES = ['procedural', 'medical', 'financial', 'closed'];

export const batchStage = (batch) => {
  const status = String((batch && batch.status) || 'procedural');
  if (status === 'paid' || status === 'settled') return 'paid';
  if (BATCH_STAGES.includes(status)) return status;
  // الباتشات القديمة اللي اتفتحت بحالة draft/submitted بتبدأ من المراجعة الإجرائية
  return 'procedural';
};

export const batchTotals = (claims) => {
  const sum = (key) => claims.reduce((total, row) => total + Number(row[key] || 0), 0);
  return {
    invoiceCount: claims.length,
    gross: claims.reduce((total, row) => total + Number(row.invoice_amount_piasters || row.unit_price_piasters || row.billable_piasters || 0), 0),
    copay: sum('patient_share_piasters'),
    discount: sum('discount_piasters'),
    net: sum('net_payable_piasters'),
    paid: sum('paid_piasters'),
  };
};

const loadBatch = (db, bid) => q.get(db, `
  SELECT cb.*, p.name AS provider_name, u.full_name AS sent_by_name
  FROM claim_batches cb
  JOIN providers p ON p.id = cb.provider_id
  LEFT JOIN users u ON u.id = cb.created_by
  WHERE cb.id = ? AND cb.period_year IS NULL`, bid);

// بعد قفل المراجعة المالية مفيش تعديل: أي تغيير بيبقى بطلب من مقدم الخدمة.
const assertBatchOpen = (db, claim) => {
  if (!claim.batch_id) return;
  const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', claim.batch_id);
  if (batch && ['closed', 'settled', 'paid'].includes(String(batch.status))) {
    throw new HttpError(409, 'This consolidated claim is closed. Changes go through a request from the provider.');
  }
};
