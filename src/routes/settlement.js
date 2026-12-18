// المطالبة المجمعة الشهرية لمقدم الخدمة: إنشاء الباتش، الفواتير الإلكترونية، المراجعة، القفل، السداد، والإشعارات
import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { audit, notifyProvider, notifyRole } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters } from '../lib/money.js';
import { text, oneOf, HttpError } from '../lib/validate.js';
import { providerScope } from '../lib/pricing.js';
import { nextCode } from '../lib/codes.js';
import {
  BATCH_STATUS, LOCKED_STATUSES, batchLocked, batchTotals, invoiceWithClaims, maybeCloseBatch,
  refreshBatchTotals, allocateAdminFee, settleInvoice, addDeductionNotice, addTaxDeductionNotice,
  rereviewDeadline, periodOf, periodLabel, batchCharges, computeBatch,
} from '../lib/settlement.js';

const METHODS = { bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash' };
const DEDUCTION_KINDS = {
  contract_discount: 'Contract discount',
  patient_share: 'Patient share',
  admin_fee: 'Admin fee',
  partial_rejection: 'Partial rejection',
  full_rejection: 'Full rejection',
};

const visibleProviders = (db, user) => (user.role === 'provider' ? providerScope(db, user.provider_id) : null);

const loadBatch = (db, id, user) => {
  const batch = q.get(db, `SELECT cb.*, p.name AS provider_name FROM claim_batches cb
                           JOIN providers p ON p.id = cb.provider_id WHERE cb.id = ?`, id);
  if (!batch) throw new HttpError(404, 'The batch does not exist.');
  if (user.role === 'provider') {
    const scope = visibleProviders(db, user);
    if (!scope.includes(Number(batch.provider_id))) throw new HttpError(403, 'This batch belongs to another provider.');
  } else if (!['admin', 'claims', 'approvals'].includes(user.role)) {
    throw new HttpError(403, 'Claim batches are available to the claims desk and providers.');
  }
  return batch;
};

// مقدم الخدمة بيشوف باتشاته، ومكتب المطالبات بيشوف الكل
const settlementAccess = (req, res, next) => {
  if (req.user && req.user.role === 'provider') return next();
  return requirePerm('claims', 'view')(req, res, next);
};
// بعض الأفعال مسموحة لمقدم الخدمة على باتشاته (فتح الباتش وطلب إعادة المراجعة)
const allowProvider = (module, action) => (req, res, next) => {
  if (req.user && req.user.role === 'provider') return next();
  return requirePerm(module, action)(req, res, next);
};

export default function settlementRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(settlementAccess);

  // قائمة الباتشات
  r.get('/', (req, res) => {
    const scope = visibleProviders(db, req.user);
    const where = scope ? `cb.provider_id IN (${scope.map(() => '?').join(',')})` : '1=1';
    const batches = q.all(db, `SELECT cb.*, p.name AS provider_name,
        (SELECT COUNT(*) FROM batch_invoices bi WHERE bi.batch_id = cb.id) AS invoices_count,
        (SELECT COUNT(*) FROM claims c WHERE c.batch_id = cb.id) AS claims_count
      FROM claim_batches cb JOIN providers p ON p.id = cb.provider_id
      WHERE ${where} ORDER BY cb.created_at DESC, cb.id DESC LIMIT 100`, ...(scope || []));
    const providers = q.all(db, "SELECT id, name, type FROM providers ORDER BY name");
    res.render('settlement/index', {
      title: 'Provider settlement', batches, BATCH_STATUS, periodLabel, providers,
    });
  });

  // إنشاء/فتح باتش الشهر لمقدم خدمة
  r.post('/batches', allowProvider('claims', 'create'), (req, res) => {
    const { year, month } = periodOf(new Date());
    const y = Number(req.body.period_year || year);
    const m = Number(req.body.period_month || month);
    if (!Number.isInteger(y) || y < 2024 || y > 2100) throw new HttpError(400, 'Choose a valid year.');
    if (!Number.isInteger(m) || m < 1 || m > 12) throw new HttpError(400, 'Choose a valid month.');
    let providerId = Number(req.body.provider_id || 0);
    if (req.user.role === 'provider') providerId = Number(req.user.provider_id);
    if (!providerId) throw new HttpError(400, 'Choose the provider.');
    const existing = q.get(db, 'SELECT * FROM claim_batches WHERE provider_id = ? AND period_year = ? AND period_month = ?',
      providerId, y, m);
    if (existing) { res.redirect(303, `/settlement/${existing.id}`); return; }
    const batchNo = nextCode(db, { table: 'claim_batches', column: 'batch_no', prefix: 'BT' });
    const at = nowIso();
    const ins = q.run(db, `INSERT INTO claim_batches (batch_no, provider_id, period_year, period_month, status, note, created_by, created_at, updated_at)
                           VALUES (?,?,?,?,?,?,?,?,?)`, batchNo, providerId, y, m, 'draft', null, req.user.id, at, at);
    audit(db, req.user.id, 'settlement.batch_created', 'claim_batch', ins.lastId, { batch_no: batchNo, period: periodLabel(y, m) });
    setFlash(db, req, msgFor(req)('Batch {no} opened for {period}.', { no: batchNo, period: periodLabel(y, m) }));
    res.redirect(303, `/settlement/${ins.lastId}`);
  });

  // صفحة الباتش
  r.get('/:id', (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    const totals = batchTotals(db, batch.id);
    const unbatched = q.all(db, `SELECT c.*, s.name AS service_name, u.full_name AS member_name
      FROM claims c JOIN services s ON s.id = c.service_id JOIN users u ON u.id = c.member_id
      WHERE c.provider_id = ? AND c.batch_id IS NULL AND c.status IN ('received','calculated')
        AND NOT EXISTS (SELECT 1 FROM approval_requests ar2
                        WHERE ar2.id = c.approval_request_id
                          AND ar2.delivered_at IS NOT NULL AND ar2.member_confirmed_at IS NULL)
      ORDER BY c.id LIMIT 200`, batch.provider_id);
    const notices = q.all(db, 'SELECT * FROM settlement_notices WHERE batch_id = ? ORDER BY id DESC', batch.id);
    const deductions = q.all(db, 'SELECT * FROM deduction_notices WHERE batch_id = ? ORDER BY id DESC', batch.id);
    const taxes = q.all(db, 'SELECT * FROM tax_deduction_notices WHERE batch_id = ? ORDER BY id DESC', batch.id);
    const rereviews = q.all(db, `SELECT rr.*, (SELECT COUNT(*) FROM rereview_items ri WHERE ri.request_id = rr.id) AS items
                                 FROM rereview_requests rr WHERE rr.batch_id = ? ORDER BY rr.id DESC`, batch.id);
    const companies = q.all(db, 'SELECT id, name FROM companies ORDER BY name');
    const charges = batchCharges(db, batch.id);
    const calc = computeBatch(db, batch.id);
    res.render('settlement/detail', {
      title: `Batch ${batch.batch_no}`, batch, totals, unbatched, notices, deductions, taxes, rereviews,
      BATCH_STATUS, DEDUCTION_KINDS, METHODS, companies, charges, calc, locked: batchLocked(batch),
    });
  });

  // إضافة فاتورة إلكترونية (سجل، مش ملف)
  r.post('/:id/invoices', requirePerm('claims', 'create'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    if (batchLocked(batch)) throw new HttpError(400, 'The batch is closed; no invoices can be added.');
    const invoiceNo = text(req.body.invoice_no, { field: 'invoice number', max: 40, required: true });
    const invoiceDate = text(req.body.invoice_date, { field: 'invoice date', max: 20 }) || null;
    const companyId = Number(req.body.company_id || 0) || null;
    const total = parseAmountToPiasters(req.body.total, { field: 'invoice total' });
    const ins = q.run(db, `INSERT INTO batch_invoices (batch_id, invoice_no, invoice_date, company_id, total_piasters, created_by, created_at)
                           VALUES (?,?,?,?,?,?,?)`, batch.id, invoiceNo, invoiceDate, companyId, total, req.user.id, nowIso());
    audit(db, req.user.id, 'settlement.invoice_added', 'batch_invoice', ins.lastId, { batch_no: batch.batch_no, invoice_no: invoiceNo });
    setFlash(db, req, msgFor(req)('Invoice {no} added.', { no: invoiceNo }));
    res.redirect(303, `/settlement/${batch.id}`);
  });

  // شارة "تم الرفع" (بوليان + مين وامتى)
  r.post('/:id/invoices/:invoiceId/uploaded', requirePerm('claims', 'create'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    const invoice = q.get(db, 'SELECT * FROM batch_invoices WHERE id = ? AND batch_id = ?', Number(req.params.invoiceId), batch.id);
    if (!invoice) throw new HttpError(404, 'The invoice does not exist.');
    const uploaded = req.body.uploaded === '1';
    q.run(db, 'UPDATE batch_invoices SET uploaded = ?, uploaded_by = ?, uploaded_at = ? WHERE id = ?',
      uploaded ? 1 : 0, uploaded ? req.user.id : null, uploaded ? nowIso() : null, invoice.id);
    setFlash(db, req, uploaded ? 'The e-invoice is marked as uploaded.' : 'The upload mark was removed.');
    res.redirect(303, `/settlement/${batch.id}`);
  });

  // ربط مطالبة بفاتورة
  r.post('/:id/invoices/:invoiceId/attach', requirePerm('claims', 'create'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    if (batchLocked(batch)) throw new HttpError(400, 'The batch is closed.');
    const invoice = q.get(db, 'SELECT * FROM batch_invoices WHERE id = ? AND batch_id = ?', Number(req.params.invoiceId), batch.id);
    if (!invoice) throw new HttpError(404, 'The invoice does not exist.');
    const raw = req.body.claim_ids;
    const ids = [...new Set((Array.isArray(raw) ? raw : [raw]).flatMap((v) => String(v == null ? '' : v).split(','))
      .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) throw new HttpError(400, 'Select at least one claim.');
    const marks = ids.map(() => '?').join(',');
    const claims = q.all(db, `SELECT * FROM claims WHERE id IN (${marks}) AND provider_id = ? AND batch_id IS NULL`, ...ids, batch.provider_id)
      // خدمة متسلّمة ومستنية تأكيد المشترك مايصحّش تتحسب مكتملة قبل التأكيد
      .filter((claim) => {
        const ar = q.get(db, 'SELECT delivered_at, member_confirmed_at FROM approval_requests WHERE id = ?', claim.approval_request_id);
        return !(ar && ar.delivered_at && !ar.member_confirmed_at);
      });
    const created = tx(db, () => {
      claims.forEach((claim, i) => {
        const position = Number(q.get(db, 'SELECT COUNT(*) AS n FROM claims WHERE batch_id = ?', batch.id)?.n || 0) + 1;
        q.run(db, `UPDATE claims SET batch_id = ?, batch_invoice_id = ?, batch_position = ?, invoice_no = ?, updated_at = ? WHERE id = ?`,
          batch.id, invoice.id, position, `${batch.batch_no}-${String(position).padStart(2, '0')}`, nowIso(), claim.id);
      });
      q.run(db, `UPDATE claim_batches SET status = CASE WHEN status = 'draft' THEN 'submitted' ELSE status END, updated_at = ? WHERE id = ?`,
        nowIso(), batch.id);
      refreshBatchTotals(db, batch.id);
      return claims.length;
    });
    setFlash(db, req, msgFor(req)('{count} claim(s) attached to invoice {invoice}.', { count: created, invoice: invoice.invoice_no }));
    res.redirect(303, `/settlement/${batch.id}`);
  });

  // مراجعة طبية/مالية لفاتورة، والقفل لما آخر فاتورة تتأكد ماليًا
  r.post('/:id/invoices/:invoiceId/review', requirePerm('claims', 'edit'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    if (batchLocked(batch)) throw new HttpError(400, 'The batch is closed.');
    const invoice = q.get(db, 'SELECT * FROM batch_invoices WHERE id = ? AND batch_id = ?', Number(req.params.invoiceId), batch.id);
    if (!invoice) throw new HttpError(404, 'The invoice does not exist.');
    const kind = oneOf(req.body.kind, ['medical', 'financial'], { field: 'review kind' });
    if (kind === 'medical') {
      q.run(db, `UPDATE batch_invoices SET medical_review_status = 'reviewed', medical_reviewed_by = ?, medical_reviewed_at = ? WHERE id = ?`,
        req.user.id, nowIso(), invoice.id);
      q.run(db, `UPDATE claim_batches SET status = 'medical_reviewed', medical_reviewed_by = ?, medical_reviewed_at = ?, updated_at = ?
                 WHERE id = ? AND status IN ('draft','submitted','under_review')`, req.user.id, nowIso(), nowIso(), batch.id);
      setFlash(db, req, 'Medical review recorded.');
    } else {
      q.run(db, `UPDATE batch_invoices SET financial_review_status = 'reviewed', financial_reviewed_by = ?, financial_reviewed_at = ? WHERE id = ?`,
        req.user.id, nowIso(), invoice.id);
      const closed = maybeCloseBatch(db, batch.id, req.user.id);
      if (closed.closed) {
        notifyProvider(db, batch.provider_id, {
          title: `Batch ${batch.batch_no} closed`,
          body: 'The financial review is complete and the batch is closed. Settlement can start.',
          link: `/settlement/${batch.id}`,
        });
        setFlash(db, req, 'Financial review recorded — the batch is now closed.');
      } else {
        setFlash(db, req, 'Financial review recorded.');
      }
    }
    res.redirect(303, `/settlement/${batch.id}`);
  });

  // السداد على مستوى الفاتورة
  r.post('/:id/invoices/:invoiceId/settle', requirePerm('payments', 'create'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    const invoice = q.get(db, 'SELECT * FROM batch_invoices WHERE id = ? AND batch_id = ?', Number(req.params.invoiceId), batch.id);
    if (!invoice) throw new HttpError(404, 'The invoice does not exist.');
    const amount = parseAmountToPiasters(req.body.amount, { field: 'amount' });
    const method = oneOf(req.body.method, Object.keys(METHODS), { field: 'method' });
    const reference = text(req.body.reference, { field: 'reference', max: 80 }) || null;
    const result = tx(db, () => settleInvoice(db, {
      invoiceId: invoice.id, amountPiasters: amount, method, reference, note: null, userId: req.user.id,
    }));
    audit(db, req.user.id, 'settlement.paid', 'batch_invoice', invoice.id, { notice: result.noticeNo, paid: result.paid });
    notifyProvider(db, batch.provider_id, {
      title: `Settlement ${result.noticeNo}`,
      body: `A payment was recorded on invoice ${invoice.invoice_no}.`,
      link: `/settlement/${batch.id}`,
    });
    setFlash(db, req, msgFor(req)('Payment recorded, notice {notice}.', { notice: result.noticeNo }));
    res.redirect(303, `/settlement/${batch.id}`);
  });

  // إشعار خصم وإشعار خصم ضريبي
  r.post('/:id/deductions', requirePerm('claims', 'edit'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    const kind = oneOf(req.body.kind, Object.keys(DEDUCTION_KINDS), { field: 'deduction kind' });
    const amount = parseAmountToPiasters(req.body.amount, { field: 'amount' });
    const invoiceId = Number(req.body.invoice_id || 0) || null;
    const claimId = Number(req.body.claim_id || 0) || null;
    const note = text(req.body.note, { field: 'note', max: 300 }) || null;
    const out = addDeductionNotice(db, { batchId: batch.id, invoiceId, claimId, kind, amountPiasters: amount, reasonCode: null, note, userId: req.user.id });
    setFlash(db, req, msgFor(req)('Deduction notice {notice} recorded.', { notice: out.noticeNo }));
    res.redirect(303, `/settlement/${batch.id}`);
  });

  r.post('/:id/tax-deductions', requirePerm('claims', 'edit'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    const amount = parseAmountToPiasters(req.body.amount, { field: 'amount' });
    const rateBp = req.body.rate ? Math.round(Number(req.body.rate) * 100) : null;
    const invoiceId = Number(req.body.invoice_id || 0) || null;
    const reference = text(req.body.reference, { field: 'reference', max: 80 }) || null;
    const out = addTaxDeductionNotice(db, { batchId: batch.id, invoiceId, amountPiasters: amount, rateBp, reference, note: null, userId: req.user.id });
    setFlash(db, req, msgFor(req)('Tax deduction notice {notice} recorded.', { notice: out.noticeNo }));
    res.redirect(303, `/settlement/${batch.id}`);
  });

  // طلب إعادة مراجعة (مقدم الخدمة) خلال 15 يوم من إشعار السداد
  r.post('/:id/rereview', allowProvider('claims', 'view'), (req, res) => {
    const batch = loadBatch(db, Number(req.params.id), req.user);
    const lastNotice = q.get(db, 'SELECT * FROM settlement_notices WHERE batch_id = ? ORDER BY id DESC LIMIT 1', batch.id);
    const due = rereviewDeadline(lastNotice ? lastNotice.paid_at : nowIso());
    if (lastNotice && new Date(due) < new Date()) throw new HttpError(400, 'The 15-day re-review window has passed.');
    const claimIds = [...new Set((Array.isArray(req.body.claim_ids) ? req.body.claim_ids : [req.body.claim_ids])
      .flatMap((v) => String(v == null ? '' : v).split(',')).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!claimIds.length) throw new HttpError(400, 'Select at least one claim.');
    const requestNo = nextCode(db, { table: 'rereview_requests', column: 'request_no', prefix: 'RR' });
    const ins = tx(db, () => {
      const id = q.run(db, `INSERT INTO rereview_requests (request_no, batch_id, notice_id, requested_by, status, due_at, created_at)
                           VALUES (?,?,?,?,?,?,?)`, requestNo, batch.id, lastNotice ? lastNotice.id : null, req.user.id, 'open', due, nowIso()).lastId;
      const marks = claimIds.map(() => '?').join(',');
      const claims = q.all(db, `SELECT * FROM claims WHERE id IN (${marks}) AND batch_id = ?`, ...claimIds, batch.id);
      claims.forEach((c) => {
        q.run(db, `INSERT INTO rereview_items (request_id, claim_id, claim_no, deduction_piasters, provider_reason, decision)
                   VALUES (?,?,?,?,?,?)`, id, c.id, c.claim_no, 0, text(req.body.reason, { field: 'reason', max: 300 }) || null, 'pending');
      });
      return id;
    });
    notifyRole(db, 'claims', {
      title: `Re-review request ${requestNo}`,
      body: `The provider asked for a re-review on batch ${batch.batch_no}.`,
      link: `/settlement/${batch.id}`,
    });
    setFlash(db, req, msgFor(req)('Re-review request {no} sent.', { no: requestNo }));
    res.redirect(303, `/settlement/${batch.id}`);
  });

  return r;
}
