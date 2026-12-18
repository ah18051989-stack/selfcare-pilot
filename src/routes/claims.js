import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { getIcd10 } from '../db/icd10.js';
import { notify, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, computeClaim } from '../lib/money.js';
import { text, id, oneOf, HttpError } from '../lib/validate.js';
import { docsFor } from './documents.js';
import { claimPricingBrief } from '../lib/claims-advice.js';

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
         COALESCE(c.unit_price_piasters, s.contract_price_piasters) AS contract_price_piasters,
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

  r.get('/', (req, res) => {
    const allowed = ['all', 'received', 'calculated', 'partially_paid', 'paid', 'rejected'];
    const tab = allowed.includes(String(req.query.tab)) ? String(req.query.tab) : 'all';
    const where = tab === 'all' ? '1 = 1' : 'c.status = ?';
    const params = tab === 'all' ? [] : [tab];
    const rows = q.all(db, `
      SELECT c.*, s.name AS service_name, p.name AS provider_name, m.full_name AS member_name,
             ar.service_code AS svc_code, ar.request_no, v.visit_no, v.id AS visit_id, cb.batch_no
      FROM claims c
      JOIN services s ON s.id = c.service_id
      JOIN providers p ON p.id = c.provider_id
      JOIN users m ON m.id = c.member_id
      JOIN approval_requests ar ON ar.id = c.approval_request_id
      LEFT JOIN visits v ON v.id = ar.visit_id
      LEFT JOIN claim_batches cb ON cb.id = c.batch_id
      WHERE ${where}
      ORDER BY CASE c.status WHEN 'received' THEN 0 WHEN 'calculated' THEN 1 WHEN 'partially_paid' THEN 2 ELSE 3 END,
               c.created_at DESC, c.id DESC
      LIMIT 200`, ...params);
    const totals = q.get(db, `SELECT
        SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END) AS received,
        SUM(CASE WHEN status = 'calculated' THEN 1 ELSE 0 END) AS calculated,
        SUM(CASE WHEN status = 'partially_paid' THEN 1 ELSE 0 END) AS partial,
        SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
        COALESCE(SUM(CASE WHEN status IN ('calculated','partially_paid') THEN net_payable_piasters - paid_piasters ELSE 0 END), 0) AS outstanding
      FROM claims`);
    res.render('claims/list', { title: 'Claims', rows, tab, totals: totals || {}, STATUS_LABEL });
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
      docs: docsFor(db, 'claim', cid),
      docEntity: { type: 'claim', id: cid, back: `/claims/${cid}` },
      canUpload: true, canRequest: true, canReview: true,
    });
  });

  r.post('/:id/calculate', requirePerm('claims', 'edit'), (req, res) => {
    const cid = id(req.params.id, { field: 'claim' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'Claim not found.');
    if (!['received', 'calculated'].includes(claim.status) || Number(claim.paid_piasters) > 0) {
      throw new HttpError(409, 'A claim with payments or closed cannot be recalculated.');
    }
    const invoiceNo = text(req.body.invoice_no, { field: 'invoice number', max: 60 });
    const invoiceAmount = parseAmountToPiasters(req.body.invoice_amount);
    if (!invoiceAmount) throw new HttpError(400, 'The invoice amount is not valid (for example 1200 or 1200.50).');

    // تحمّل الأدوية المسجل على المشترك (10% مثلاً) بيتضاف لنسبة تحمّله على خدمات الأدوية
    const memberRow = q.get(db, 'SELECT drug_loading_bps FROM users WHERE id = ?', claim.member_id);
    const loadingBps = claim.category === 'Drugs' ? Number(memberRow && memberRow.drug_loading_bps || 0) : 0;
    const calc = computeClaim({
      invoicePiasters: invoiceAmount,
      contractPricePiasters: claim.contract_price_piasters,
      patientShareBps: claim.patient_share_bps,
      patientShareCapPiasters: claim.patient_share_cap_piasters,
      adminFeeBps: claim.admin_fee_bps,
      loadingBps,
    });

    tx(db, () => {
      q.run(db, `UPDATE claims SET invoice_no = ?, invoice_amount_piasters = ?, billable_piasters = ?,
                   discount_piasters = ?, admin_fee_piasters = ?, patient_share_piasters = ?,
                   net_payable_piasters = ?, status = 'calculated', calculated_by = ?, calculated_at = ?, updated_at = ?
                 WHERE id = ?`,
      invoiceNo, invoiceAmount, calc.billable, calc.discount, calc.adminFee,
      calc.patientShare, calc.netPayable, req.user.id, nowIso(), nowIso(), cid);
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
    if (!['received', 'calculated'].includes(claim.status)) {
      throw new HttpError(409, 'A claim with payments cannot be rejected, or is already rejected.');
    }
    const reason = text(req.body.reason, { field: 'rejection reason', min: 3, max: 1000 });

    tx(db, () => {
      q.run(db, `UPDATE claims SET status = 'rejected', rejection_reason = ?, updated_at = ? WHERE id = ?`, reason, nowIso(), cid);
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
