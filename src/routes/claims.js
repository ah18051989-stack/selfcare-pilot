import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { notify, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, computeClaim } from '../lib/money.js';
import { text, id, oneOf, HttpError } from '../lib/validate.js';
import { docsFor } from './documents.js';
import { claimPricingBrief } from '../lib/claims-advice.js';

const STATUS_LABEL = {
  received: 'مستلمة (بانتظار التسعير)',
  calculated: 'محسوبة',
  partially_paid: 'مسددة جزئيًا',
  paid: 'مسددة بالكامل',
  rejected: 'مرفوضة',
};

const METHODS = { bank_transfer: 'تحويل بنكي', cheque: 'شيك', cash: 'نقدي' };

const loadClaim = (db, cid) => q.get(db, `
  SELECT c.*, s.name AS service_name, s.code AS service_code,
         COALESCE(c.unit_price_piasters, s.contract_price_piasters) AS contract_price_piasters,
         s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps,
         p.name AS provider_name, p.type AS provider_type,
         m.full_name AS member_name, m.email AS member_email, m.employee_no,
         ar.request_no, ar.medical_recommendation, ar.estimated_amount_piasters,
         ar.service_code AS svc_code, ar.visit_id,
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
    res.render('claims/list', { title: 'الكليمز', rows, tab, totals: totals || {}, STATUS_LABEL });
  });

  r.get('/:id', (req, res) => {
    const cid = id(req.params.id, { field: 'المطالبة' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'المطالبة غير موجودة.');
    const payments = q.all(db, `
      SELECT pm.*, u.full_name AS by_name FROM payments pm
      JOIN users u ON u.id = pm.created_by
      WHERE pm.claim_id = ? ORDER BY pm.created_at DESC, pm.id DESC`, cid);
    const remaining = Math.max(0, Number(claim.net_payable_piasters) - Number(claim.paid_piasters));
    res.render('claims/detail', {
      title: claim.claim_no, claim, payments, remaining, STATUS_LABEL, METHODS,
      brief: claimPricingBrief(db, cid),
      docs: docsFor(db, 'claim', cid),
      docEntity: { type: 'claim', id: cid, back: `/claims/${cid}` },
      canUpload: true, canRequest: true, canReview: true,
    });
  });

  r.post('/:id/calculate', requirePerm('claims', 'edit'), (req, res) => {
    const cid = id(req.params.id, { field: 'المطالبة' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'المطالبة غير موجودة.');
    if (!['received', 'calculated'].includes(claim.status) || Number(claim.paid_piasters) > 0) {
      throw new HttpError(409, 'مش ممكن نعيد حساب مطالبة اتسدد منها أي مبلغ أو اتقفلت.');
    }
    const invoiceNo = text(req.body.invoice_no, { field: 'رقم الفاتورة', max: 60 });
    const invoiceAmount = parseAmountToPiasters(req.body.invoice_amount);
    if (!invoiceAmount) throw new HttpError(400, 'قيمة الفاتورة غير صحيحة (مثال: 1200 أو 1200.50).');

    const calc = computeClaim({
      invoicePiasters: invoiceAmount,
      contractPricePiasters: claim.contract_price_piasters,
      patientShareBps: claim.patient_share_bps,
      patientShareCapPiasters: claim.patient_share_cap_piasters,
      adminFeeBps: claim.admin_fee_bps,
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
        title: `تم تسعير المطالبة ${claim.claim_no}`,
        body: `صافي المستحق لمقدم الخدمة ${(calc.netPayable / 100).toFixed(2)} ج.م بعد الخصم والمصاريف الإدارية وتحمل المريض.`,
        link: `/portal/claims/${cid}`,
      });
      notify(db, claim.member_id, {
        title: `تم حساب مطالبتك ${claim.claim_no}`,
        body: `قيمة الفاتورة ${(invoiceAmount / 100).toFixed(2)} ج.م، وصافي المستحق لمقدم الخدمة ${(calc.netPayable / 100).toFixed(2)} ج.م. تحمّلك المطلوب دفعه لمقدم الخدمة: ${(calc.patientShare / 100).toFixed(2)} ج.م.`,
        link: '/member/claims',
      });
    });

    setFlash(db, req, `تم حساب المطالبة ${claim.claim_no}: صافي الوثيقة ${(calc.netPayable / 100).toFixed(2)} ج.م، تحمّل المريض ${(calc.patientShare / 100).toFixed(2)} ج.م.`);
    res.redirect(303, `/claims/${cid}`);
  });

  r.post('/:id/pay', requirePerm('claims', 'edit'), (req, res) => {
    const cid = id(req.params.id, { field: 'المطالبة' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'المطالبة غير موجودة.');
    if (!['calculated', 'partially_paid'].includes(claim.status)) {
      throw new HttpError(409, 'المطالبة مش جاهزة للسداد (لازم تتسعّر الأول، ومش مسموح بعد الرفض أو السداد الكامل).');
    }
    const remaining = Number(claim.net_payable_piasters) - Number(claim.paid_piasters);
    if (remaining <= 0) throw new HttpError(409, 'مفيش مبلغ متبقي على المطالبة دي.');

    const mode = oneOf(req.body.mode, ['full', 'partial'], { field: 'نوع السداد' });
    const method = oneOf(req.body.method, Object.keys(METHODS), { field: 'طريقة السداد' });
    const reference = String(req.body.reference || '').trim().slice(0, 100) || null;
    let amount = remaining;
    if (mode === 'partial') {
      amount = parseAmountToPiasters(req.body.amount);
      if (!amount) throw new HttpError(400, 'مبلغ السداد الجزئي غير صحيح.');
      if (amount > remaining) throw new HttpError(400, `المبلغ أكبر من المتبقي (${(remaining / 100).toFixed(2)} ج.م).`);
    }

    tx(db, () => {
      q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, created_by, created_at)
                 VALUES (?,?,?,?,?,?,?)`,
      cid, amount, method, reference, mode === 'partial' ? 'سداد جزئي' : 'سداد كامل', req.user.id, nowIso());
      const paid = Number(claim.paid_piasters) + amount;
      const status = paid >= Number(claim.net_payable_piasters) ? 'paid' : 'partially_paid';
      q.run(db, 'UPDATE claims SET paid_piasters = ?, status = ?, updated_at = ? WHERE id = ?', paid, status, nowIso(), cid);
      audit(db, req.user.id, 'claim.payment', 'claim', cid, { amount, method, mode, paid, status });
      notifyProvider(db, claim.provider_id, {
        title: `سداد على المطالبة ${claim.claim_no}`,
        body: `تم تسجيل سداد ${(amount / 100).toFixed(2)} ج.م (${METHODS[method]}).`,
        link: `/portal/claims/${cid}`,
      });
      notify(db, claim.member_id, {
        title: `سداد على مطالبتك ${claim.claim_no}`,
        body: `تم تسجيل سداد ${(amount / 100).toFixed(2)} ج.م (${METHODS[method]}). ${status === 'paid' ? 'المطالبة اتسددت بالكامل.' : `المتبقي ${((remaining - amount) / 100).toFixed(2)} ج.م.`}`,
        link: '/member/claims',
      });
    });

    setFlash(db, req, `تم تسجيل سداد ${(amount / 100).toFixed(2)} ج.م على ${claim.claim_no}.`);
    res.redirect(303, `/claims/${cid}`);
  });

  r.post('/:id/reject', requirePerm('claims', 'edit'), (req, res) => {
    const cid = id(req.params.id, { field: 'المطالبة' });
    const claim = loadClaim(db, cid);
    if (!claim) throw new HttpError(404, 'المطالبة غير موجودة.');
    if (!['received', 'calculated'].includes(claim.status)) {
      throw new HttpError(409, 'مش ممكن نرفض مطالبة اتسدد منها مبلغ أو مرفوضة خلاص.');
    }
    const reason = text(req.body.reason, { field: 'سبب الرفض', min: 3, max: 1000 });

    tx(db, () => {
      q.run(db, `UPDATE claims SET status = 'rejected', rejection_reason = ?, updated_at = ? WHERE id = ?`, reason, nowIso(), cid);
      audit(db, req.user.id, 'claim.rejected', 'claim', cid, { reason });
      notify(db, claim.member_id, {
        title: `تم رفض مطالبتك ${claim.claim_no}`,
        body: reason,
        link: '/member/claims',
      });
    });

    setFlash(db, req, `تم رفض المطالبة ${claim.claim_no}.`);
    res.redirect(303, `/claims/${cid}`);
  });

  return r;
}
