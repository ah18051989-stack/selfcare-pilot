// المطالبة المجمعة الشهرية لمقدم الخدمة: الفواتير الإلكترونية، المراجعة، القفل، وتوزيع المصاريف الإدارية.
// القرارات المحفوظة في /workspace/settlement-model.md — أي تغيير فيها يحتاج قرار من المستخدم.
import { q, tx } from '../db/index.js';
import { refreshProviderBalance } from './balances.js';
import { nextCode } from './codes.js';
import { notifyProvider } from './notify.js';

export const BATCH_STATUS = {
  draft: 'Draft',
  submitted: 'Submitted',
  under_review: 'Under review',
  medical_reviewed: 'Medical review done',
  financial_reviewed: 'Financial review done',
  closed: 'Closed',
  settled: 'Fully settled',
};

// الباتش اللي بيتقفل ممنوع يتعدل، إلا مطالبة دخلها طلب إعادة مراجعة مفتوح
export const LOCKED_STATUSES = ['closed', 'settled'];

export const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

export const periodOf = (date = new Date()) => ({
  year: date.getUTCFullYear(),
  month: date.getUTCMonth() + 1,
});

export const periodLabel = (year, month) => `${year}-${String(month).padStart(2, '0')}`;

// توزيع المصاريف الإدارية على الفواتير بنسبة صافي كل فاتورة، والباقي من التقريب على أكبر فاتورة
export function allocateAdminFee(invoiceNets, adminFee) {
  const total = invoiceNets.reduce((sum, n) => sum + Number(n || 0), 0);
  const fee = Math.max(0, Math.round(Number(adminFee) || 0));
  if (!invoiceNets.length) return [];
  if (!total || !fee) return invoiceNets.map(() => 0);
  const raw = invoiceNets.map((n) => Math.floor((Number(n || 0) * fee) / total));
  let rest = fee - raw.reduce((a, b) => a + b, 0);
  if (rest > 0) {
    let biggest = 0;
    invoiceNets.forEach((n, i) => { if (Number(n || 0) > Number(invoiceNets[biggest] || 0)) biggest = i; });
    raw[biggest] += rest;
  }
  return raw;
}

export const batchLocked = (batch) => LOCKED_STATUSES.includes(String(batch?.status || ''));

// فاتورة واحدة مع مطالباتها وأرقامها
export function invoiceWithClaims(db, invoiceId) {
  const invoice = q.get(db, 'SELECT * FROM batch_invoices WHERE id = ?', invoiceId);
  if (!invoice) return null;
  const claims = q.all(db, `SELECT c.*, s.name AS service_name, u.full_name AS member_name
                            FROM claims c JOIN services s ON s.id = c.service_id JOIN users u ON u.id = c.member_id
                            WHERE c.batch_invoice_id = ? ORDER BY c.id`, invoiceId);
  const net = claims.reduce((sum, c) => sum + Number(c.net_payable_piasters || 0), 0);
  const paid = claims.reduce((sum, c) => sum + Number(c.paid_piasters || 0), 0);
  return { invoice, claims, net, paid, remaining: Math.max(0, net - paid) };
}

// إجماليات الباتش: كل فاتورة مع صافيها ومسددها
export function batchTotals(db, batchId) {
  const invoices = q.all(db, 'SELECT * FROM batch_invoices WHERE batch_id = ? ORDER BY id', batchId);
  const rows = invoices.map((invoice) => {
    const agg = q.get(db, `SELECT COUNT(*) AS claims, COALESCE(SUM(net_payable_piasters),0) AS net,
                                 COALESCE(SUM(paid_piasters),0) AS paid
                          FROM claims WHERE batch_invoice_id = ?`, invoice.id);
    return {
      invoice,
      claims: Number(agg.claims || 0),
      net: Number(agg.net || 0),
      paid: Number(agg.paid || 0),
      remaining: Math.max(0, Number(agg.net || 0) - Number(agg.paid || 0)),
    };
  });
  const net = rows.reduce((s, r) => s + r.net, 0);
  const paid = rows.reduce((s, r) => s + r.paid, 0);
  return { rows, net, paid, remaining: Math.max(0, net - paid) };
}

// المراجعة المالية لآخر فاتورة + الشارة = قفل الباتش
export function maybeCloseBatch(db, batchId, userId) {
  const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
  if (!batch || batchLocked(batch)) return { closed: false, batch };
  const open = q.get(db, `SELECT COUNT(*) AS n FROM batch_invoices
                          WHERE batch_id = ? AND financial_review_status <> 'reviewed'`, batchId);
  if (Number(open.n || 0) > 0) return { closed: false, batch };
  const invoices = q.get(db, 'SELECT COUNT(*) AS n FROM batch_invoices WHERE batch_id = ?', batchId);
  if (!Number(invoices.n || 0)) return { closed: false, batch };
  const at = nowIso();
  q.run(db, `UPDATE claim_batches SET status = 'closed', reviewed_badge = 1, closed_by = ?, closed_at = ?,
             financial_reviewed_by = ?, financial_reviewed_at = ?, updated_at = ? WHERE id = ?`,
    userId, at, userId, at, at, batchId);
  refreshBatchTotals(db, batchId);
  openDue(db, batchId, userId);
  return { closed: true, batch: q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', batchId) };
}

// ===== قفل تأكيد المشترك =====
// الخدمة لازم تكون متسلّمة ومشترك أكد استلامها قبل ما المطالبة تدخل دفعة أو تتقفل أو تتدفع.
// القفل على السيرفر، وبيتطبق على كل مسار بيحرّك فلوس مش على زرار الإغلاق بس.
export function unconfirmedClaims(db, batchId) {
  return q.all(db, `SELECT c.id, c.claim_no, c.net_payable_piasters, ar.service_code,
                           ar.delivered_at, ar.member_confirmed_at, m.full_name AS member_name
                    FROM claims c
                    JOIN approval_requests ar ON ar.id = c.approval_request_id
                    LEFT JOIN users m ON m.id = c.member_id
                    WHERE c.batch_id = ? AND (ar.delivered_at IS NULL OR ar.member_confirmed_at IS NULL)
                    ORDER BY c.id`, batchId);
}

// مطالبة واحدة جاهزة للدفعة؟ نفس الشرط على مستوى المطالبة
export function claimConfirmed(db, claimId) {
  const row = q.get(db, `SELECT ar.delivered_at, ar.member_confirmed_at FROM claims c
                         JOIN approval_requests ar ON ar.id = c.approval_request_id WHERE c.id = ?`, claimId);
  return Boolean(row && row.delivered_at && row.member_confirmed_at);
}

// ===== مصدر واحد لأرقام مستحقات مقدم الخدمة =====
// كل شاشة بتسأل الدالة دي: حجم التعامل، الصافي، المسدد، الاستقطاعات المؤكدة، والرصيد.
// المرفوض خارج الحساب، والاستقطاع المؤكد بيتخصم، والباقي من الرد الجزئي كذلك.
export function providerDues(db, providerId) {
  const sums = q.get(db, `SELECT
      COALESCE(SUM(COALESCE(c.invoice_amount_piasters, c.net_payable_piasters, 0)), 0) AS gross,
      COALESCE(SUM(c.patient_share_piasters), 0) AS copay,
      COALESCE(SUM(c.discount_piasters), 0) AS discount,
      COALESCE(SUM(c.net_payable_piasters), 0) AS net,
      COALESCE(SUM(c.paid_piasters), 0) AS paid,
      COUNT(*) AS invoices
    FROM claims c WHERE c.provider_id = ? AND c.status <> 'rejected'`, providerId) || {};
  const deductions = q.get(db, `SELECT
      COALESCE(SUM(CASE WHEN status = 'upheld' THEN amount_piasters
                        WHEN status = 'partially_refunded' THEN amount_piasters - COALESCE(refund_piasters, 0)
                        ELSE 0 END), 0) AS notice,
      COALESCE(SUM(CASE WHEN status = 'refunded' THEN amount_piasters
                        WHEN status = 'partially_refunded' THEN COALESCE(refund_piasters, 0)
                        ELSE 0 END), 0) AS refunded
    FROM claim_deductions WHERE provider_id = ?`, providerId) || {};
  const openDue = q.get(db, `SELECT COALESCE(SUM(amount_piasters), 0) AS amount, COUNT(*) AS n
                             FROM settlement_dues WHERE provider_id = ? AND status = 'due'`, providerId) || {};
  const net = Number(sums.net || 0);
  const paid = Number(sums.paid || 0);
  const notice = Number(deductions.notice || 0);
  return {
    gross: Number(sums.gross || 0),
    copay: Number(sums.copay || 0),
    discount: Number(sums.discount || 0),
    net,
    paid,
    invoices: Number(sums.invoices || 0),
    deductionsNotice: notice,
    deductionsRefunded: Number(deductions.refunded || 0),
    balance: net - notice - paid,
    openDue: Number(openDue.amount || 0),
    openDueCount: Number(openDue.n || 0),
  };
}

// ===== المستحق الآلي للسداد =====
// أول ما قرار الكليمز يتقفل، المطالبة المجمعة بتتحول للسداد لوحدها: مستحق بتاريخ استحقاق
// محسوب من تاريخ إرسال المطالبة + مدة الدورة اللي في العقد. مفيش خطوة يدوية في النص.
export function openDue(db, batchId, userId) {
  const existing = q.get(db, 'SELECT * FROM settlement_dues WHERE batch_id = ?', batchId);
  if (existing) return existing;
  const pre = q.get(db, 'SELECT status FROM claim_batches WHERE id = ?', batchId);
  if (!pre || !['closed', 'settled'].includes(String(pre.status))) return null;
  // المستحق بيتحسب على الصافي بعد الرسوم، فبنضمن إن إجماليات الباتش محدثة قبل الحساب
  refreshBatchTotals(db, batchId);
  const batch = q.get(db, `SELECT cb.*, COALESCE(p.settlement_days, 60) AS settlement_days, p.name AS provider_name
                          FROM claim_batches cb JOIN providers p ON p.id = cb.provider_id WHERE cb.id = ?`, batchId);
  if (!batch) return null;
  const paid = Number(q.get(db, 'SELECT COALESCE(SUM(paid_piasters), 0) AS s FROM claims WHERE batch_id = ?', batchId)?.s || 0);
  let payable = Number(batch.net_piasters || 0);
  if (!payable) {
    payable = Number(q.get(db, `SELECT COALESCE(SUM(COALESCE(net_payable_piasters, invoice_amount_piasters, 0)), 0) AS g
                               FROM claims WHERE batch_id = ?`, batchId)?.g || 0);
  }
  const amount = Math.max(0, payable - paid);
  // مطالبة اتسدّدت قبل الميزة: المستحق بيتقفل مدفوع على طول بدل سطر بصفر
  const closedAtBirth = amount <= 0;
  const sentAt = batch.created_at ? new Date(batch.created_at).getTime() : Date.now();
  const dueAt = new Date(sentAt + Number(batch.settlement_days || 60) * 86400000).toISOString();
  const at = nowIso();
  refreshProviderBalance(db, batch.provider_id, { reason: 'due-opened' });
  const res = q.run(db, `INSERT INTO settlement_dues (batch_id, provider_id, amount_piasters, due_at, status, paid_at, created_at)
                         VALUES (?,?,?,?,?,?,?)`,
    batchId, batch.provider_id, amount, dueAt, closedAtBirth ? 'paid' : 'due', closedAtBirth ? at : null, at);
  if (closedAtBirth) return q.get(db, 'SELECT * FROM settlement_dues WHERE id = ?', res.lastId);
  notifyProvider(db, batch.provider_id, {
    title: `المطالبة المجمعة ${batch.batch_no} اتحولت للسداد`,
    body: `قرار الكليمز اتقفل، والمستحق ${(amount / 100).toFixed(2)} EGP ميعاده ${dueAt.slice(0, 10)}.`,
    link: '/settlement',
  });
  return q.get(db, 'SELECT * FROM settlement_dues WHERE id = ?', res.lastId);
}

// إعادة حساب إجماليات الباتش وتحديث حالته (بدون قفل)
// بيكتب الصافي المحسوب على كل مطالبة كمان، عشان السداد يمشي على نفس الأرقام
export function refreshBatchTotals(db, batchId) {
  const calc = computeBatch(db, batchId);
  if (!calc) return null;
  calc.lines.forEach((line) => {
    q.run(db, 'UPDATE claims SET net_payable_piasters = ?, updated_at = ? WHERE id = ?', line.net, nowIso(), line.claim.id);
  });
  const settled = Number(q.get(db, `SELECT COALESCE(SUM(paid_piasters),0) AS s FROM settlement_notices WHERE batch_id = ?`, batchId)?.s || 0);
  q.run(db, `UPDATE claim_batches SET subtotal_piasters = ?, admin_fee_piasters = ?, deductions_piasters = ?, net_piasters = ?,
             settled_piasters = ?, updated_at = ? WHERE id = ?`,
    calc.gross, calc.adminFee + calc.tax, calc.discount + calc.patientShare + calc.deductions, calc.payable, settled, nowIso(), batchId);
  const totals = batchTotals(db, batchId);
  const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
  if (batchLocked(batch) && totals.remaining === 0 && totals.rows.length) {
    q.run(db, `UPDATE claim_batches SET status = 'settled', updated_at = ? WHERE id = ?`, nowIso(), batchId);
  }
  // رصيد المقدم بيتحدّث في نفس المعاملة اللي غيّرت المطالبات
  if (batch) refreshProviderBalance(db, batch.provider_id, { reason: 'batch-totals' });
  return q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
}

export const nextInvoiceNoticeNo = (db, prefix) => nextCode(db, { table: 'deduction_notices', column: 'notice_no', prefix });

// ===== السداد على مستوى الفاتورة =====
// بيسدد المطالبات اللي جوه الفاتورة بالترتيب بالمبلغ المتاح، وبيولّد إشعار سداد بسطوره
export function settleInvoice(db, { invoiceId, amountPiasters, method, reference, note, userId }) {
  const amount = Math.round(Number(amountPiasters) || 0);
  if (amount <= 0) throw new Error('amount');
  const invoice = q.get(db, 'SELECT * FROM batch_invoices WHERE id = ?', invoiceId);
  if (!invoice) throw new Error('invoice');
  const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', invoice.batch_id);
  if (batchLocked(batch) && batch.status !== 'closed' && batch.status !== 'settled') throw new Error('locked');
  const claims = q.all(db, `SELECT * FROM claims WHERE batch_invoice_id = ? ORDER BY id`, invoiceId);
  const open = claims.map((c) => ({ c, due: Math.max(0, Number(c.net_payable_piasters || 0) - Number(c.paid_piasters || 0)) }))
    .filter((x) => x.due > 0);
  if (!open.length) throw new Error('nothing-due');
  const available = Math.min(amount, open.reduce((s, x) => s + x.due, 0));

  const noticeNo = nextCode(db, { table: 'settlement_notices', column: 'notice_no', prefix: 'SN' });
  const paidAt = nowIso();
  const noticeId = q.run(db, `INSERT INTO settlement_notices (notice_no, batch_id, invoice_id, paid_piasters, deducted_piasters,
                              method, reference, note, paid_at, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    noticeNo, invoice.batch_id, invoiceId, available, 0, method, reference, note, paidAt, userId, paidAt).lastId;

  let left = available;
  for (const { c, due } of open) {
    if (left <= 0) break;
    const pay = Math.min(due, left);
    left -= pay;
    const newPaid = Number(c.paid_piasters || 0) + pay;
    const status = newPaid >= Number(c.net_payable_piasters || 0) ? 'paid' : 'partially_paid';
    q.run(db, 'UPDATE claims SET paid_piasters = ?, status = ?, updated_at = ? WHERE id = ?', newPaid, status, nowIso(), c.id);
    q.run(db, `INSERT INTO settlement_notice_lines (notice_id, claim_id, claim_no, paid_piasters, deducted_piasters, reason)
               VALUES (?,?,?,?,?,?)`, noticeId, c.id, c.claim_no, pay, 0, null);
  }
  refreshBatchTotals(db, invoice.batch_id);
  return { noticeId, noticeNo, paid: available };
}

// إشعار خصم على مطالبة/فاتورة أو على الباتش
export function addDeductionNotice(db, { batchId, invoiceId, claimId, kind, amountPiasters, reasonCode, note, userId }) {
  const noticeNo = nextCode(db, { table: 'deduction_notices', column: 'notice_no', prefix: 'DN' });
  const at = nowIso();
  const res = q.run(db, `INSERT INTO deduction_notices (notice_no, batch_id, invoice_id, claim_id, kind, amount_piasters,
                        reason_code, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    noticeNo, batchId, invoiceId || null, claimId || null, kind, Math.round(Number(amountPiasters) || 0), reasonCode || null, note || null, userId, at);
  refreshBatchTotals(db, batchId);
  return { id: res.lastId, noticeNo };
}

export function addTaxDeductionNotice(db, { batchId, invoiceId, amountPiasters, rateBp, reference, note, userId }) {
  const noticeNo = nextCode(db, { table: 'tax_deduction_notices', column: 'notice_no', prefix: 'TX' });
  const at = nowIso();
  const res = q.run(db, `INSERT INTO tax_deduction_notices (notice_no, batch_id, invoice_id, amount_piasters, rate_bp, reference, note, created_by, created_at)
                        VALUES (?,?,?,?,?,?,?,?,?)`,
    noticeNo, batchId, invoiceId || null, Math.round(Number(amountPiasters) || 0), rateBp == null ? null : Math.round(Number(rateBp)), reference || null, note || null, userId, at);
  refreshBatchTotals(db, batchId);
  return { id: res.lastId, noticeNo };
}

// إعادة المراجعة: خلال 15 يوم من إشعار السداد
export const REREVIEW_DAYS = 15;
export function rereviewDeadline(fromIso) {
  const d = new Date(fromIso || nowIso());
  d.setUTCDate(d.getUTCDate() + REREVIEW_DAYS);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
export function rereviewOpen(db, claimId) {
  return Boolean(q.get(db, `SELECT 1 AS x FROM rereview_items ri JOIN rereview_requests rr ON rr.id = ri.request_id
                            WHERE ri.claim_id = ? AND rr.status = 'open'`, claimId));
}

// ===== نسب مقدم الخدمة =====
// المصاريف الإدارية والضرائب: نسبة على إجمالي الباتش (نسبة مقدم الخدمة).
// خصم التعاقد: نسبة لكل فئة خدمة عند مقدم الخدمة. الضرائب والرسوم لا تمس رصيد المشترك.
export function providerRates(db, providerId) {
  const row = q.get(db, 'SELECT admin_fee_bps, tax_bps, contract_discount_bps, admin_fee_base FROM providers WHERE id = ?', providerId) || {};
  return {
    adminFeeBase: row.admin_fee_base || 'net',
    adminFeeBps: Number(row.admin_fee_bps || 0),
    taxBps: Number(row.tax_bps || 0),
    contractDiscountBps: Number(row.contract_discount_bps || 0),
  };
}

export function categoryRate(db, providerId, category) {
  const row = q.get(db, 'SELECT discount_bps FROM provider_category_rates WHERE provider_id = ? AND category = ?', providerId, String(category || ''));
  return row ? Number(row.discount_bps || 0) : null;
}

export const bpsOf = (amountPiasters, bps) => Math.round((Number(amountPiasters || 0) * Number(bps || 0)) / 10000);

// توزيع نسبة على الفواتير: كل فاتورة بنسبتها، والباقي من التقريب على أكبر فاتورة
export function spreadRate(invoiceGross, bps) {
  const rows = invoiceGross.map((g) => bpsOf(g, bps));
  const total = bpsOf(invoiceGross.reduce((s, g) => s + Number(g || 0), 0), bps);
  let rest = total - rows.reduce((a, b) => a + b, 0);
  if (rest > 0 && rows.length) {
    let biggest = 0;
    invoiceGross.forEach((g, i) => { if (Number(g || 0) > Number(invoiceGross[biggest] || 0)) biggest = i; });
    rows[biggest] += rest;
  }
  return rows;
}

// المصاريف الإدارية والضرائب على إجمالي الباتش، موزعة على فواتيره
export function batchCharges(db, batchId) {
  const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
  if (!batch) return { gross: 0, adminFee: 0, tax: 0, perInvoice: [], rates: {} };
  const invoices = q.all(db, 'SELECT * FROM batch_invoices WHERE batch_id = ? ORDER BY id', batchId);
  const grossRows = invoices.map((inv) => Number(q.get(db,
    'SELECT COALESCE(SUM(COALESCE(invoice_amount_piasters, net_payable_piasters, 0)),0) AS g FROM claims WHERE batch_invoice_id = ?',
    inv.id)?.g || 0));
  const rates = providerRates(db, batch.provider_id);
  const admin = spreadRate(grossRows, rates.adminFeeBps);
  const tax = spreadRate(grossRows, rates.taxBps);
  const gross = grossRows.reduce((s, g) => s + g, 0);
  return {
    gross,
    adminFee: bpsOf(gross, rates.adminFeeBps),
    tax: bpsOf(gross, rates.taxBps),
    rates,
    perInvoice: invoices.map((inv, i) => ({ invoice: inv, gross: grossRows[i], adminFee: admin[i], tax: tax[i] })),
  };
}

// ===== حساب الباتش بالترتيب المتفق عليه =====
// الإجمالي ← ناقص خصم التعاقد (نسبة لكل فئة خدمة) ← ناقص الاستقطاعات (تحمّل المريض وأي رفض)
// ← الصافي ← والرسوم الإدارية والضرائب بنسبة مقدم الخدمة على الصافي ده.
// الرسوم والضرائب بتتخصم من مستحق مقدم الخدمة، ومش بتأثر على رصيد المشترك.
export function computeBatch(db, batchId) {
  const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', batchId);
  if (!batch) return null;
  const rates = providerRates(db, batch.provider_id);
  const claims = q.all(db, `SELECT c.*, s.category AS service_category, s.name AS service_name
                            FROM claims c JOIN services s ON s.id = c.service_id
                            WHERE c.batch_id = ? ORDER BY c.batch_invoice_id, c.id`, batchId);
  // الاستقطاعات المؤكدة على كل مطالبة: المؤكد بالكامل، والباقي من الرد الجزئي
  const dedRows = q.all(db, `SELECT claim_id,
      COALESCE(SUM(CASE WHEN status = 'upheld' THEN amount_piasters
                        WHEN status = 'partially_refunded' THEN amount_piasters - COALESCE(refund_piasters, 0)
                        ELSE 0 END), 0) AS deducted
    FROM claim_deductions WHERE batch_id = ? GROUP BY claim_id`, batchId);
  const deductedByClaim = new Map(dedRows.map((row) => [Number(row.claim_id), Number(row.deducted || 0)]));
  const lines = claims.map((c) => {
    const gross = Number(c.invoice_amount_piasters || c.net_payable_piasters || 0);
    const rateBps = categoryRate(db, batch.provider_id, c.service_category);
    const discountBps = rateBps == null ? rates.contractDiscountBps : rateBps;
    const discount = c.status === 'rejected' ? gross : bpsOf(gross, discountBps);
    const patientShare = c.status === 'rejected' ? 0 : Number(c.patient_share_piasters || 0);
    // الاستقطاع بيتخصم بعد تحمّل المريض، وبيوصل للتسوية على طول
    const deductions = Math.min(Number(deductedByClaim.get(Number(c.id)) || 0), Math.max(0, gross - discount - patientShare));
    const net = Math.max(0, gross - discount - patientShare - deductions);
    return { claim: c, gross, discountBps, discount, patientShare, deductions, net };
  });
  const gross = lines.reduce((s, l) => s + l.gross, 0);
  const discount = lines.reduce((s, l) => s + l.discount, 0);
  const patientShare = lines.reduce((s, l) => s + l.patientShare, 0);
  const deductions = lines.reduce((s, l) => s + l.deductions, 0);
  const net = lines.reduce((s, l) => s + l.net, 0);
  // قاعدة العقد: على الصافي بعد تحمّل المشترك (net) أو على المبلغ المحتسب (billable)
  const feeBase = rates.adminFeeBase === 'billable' ? gross : net;
  const adminFee = bpsOf(feeBase, rates.adminFeeBps);
  const tax = bpsOf(net, rates.taxBps);
  const payable = Math.max(0, net - adminFee - tax);
  return { batch, rates, lines, gross, discount, patientShare, deductions, net, adminFee, tax, payable };
}
