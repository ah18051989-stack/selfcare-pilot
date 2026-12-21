import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { notify, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { id, oneOf, HttpError } from '../lib/validate.js';

import { providerBatchBrief } from '../lib/claims-advice.js';
import { refreshBatchTotals, unconfirmedClaims, providerDues } from '../lib/settlement.js';

export const METHODS = { bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash' };

const CLAIM_LABEL = {
  received: 'Awaiting pricing',
  calculated: 'Calculated',
  partially_paid: 'Partially paid',
  paid: 'Fully paid',
  rejected: 'Rejected',
};

export default function paymentRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requireRole('claims', 'admin'));
  r.use(requirePerm('payments', 'view'));

  const providerOptions = () => q.all(db, `SELECT * FROM providers WHERE active = 1 ORDER BY name LIMIT 500`);

  r.get('/', (req, res) => {
    const providerId = Number(req.query.provider) || null;
    const batches = q.all(db, `SELECT b.*, p.name AS provider_name, u.full_name AS by_name
                               FROM payment_batches b
                               JOIN providers p ON p.id = b.provider_id
                               LEFT JOIN users u ON u.id = b.created_by
                               ORDER BY b.created_at DESC, b.id DESC LIMIT 60`);
    const payments = q.all(db, `SELECT pm.*, c.claim_no, p.name AS provider_name, b.batch_no
                                FROM payments pm
                                JOIN claims c ON c.id = pm.claim_id
                                JOIN providers p ON p.id = c.provider_id
                                LEFT JOIN payment_batches b ON b.id = pm.batch_id
                                ORDER BY pm.created_at DESC, pm.id DESC LIMIT 100`);
    const totals = q.get(db, `SELECT
        COALESCE(SUM(amount_piasters), 0) AS paid_total,
        COUNT(*) AS payments_count
      FROM payments`);
    const openClaims = providerId
      ? q.all(db, `SELECT c.*, s.name AS service_name, m.full_name AS member_name
                   FROM claims c
                   JOIN services s ON s.id = c.service_id
                   JOIN users m ON m.id = c.member_id
                   WHERE c.provider_id = ? AND c.status IN ('calculated','partially_paid')
                     AND c.net_payable_piasters > c.paid_piasters
                   ORDER BY c.created_at DESC, c.id DESC`, providerId)
      : [];
    const dueByProvider = q.all(db, `SELECT p.id, p.name,
        COUNT(c.id) AS claims_count,
        COALESCE(SUM(c.net_payable_piasters - c.paid_piasters), 0) AS due
      FROM providers p
      LEFT JOIN claims c ON c.provider_id = p.id AND c.status IN ('calculated','partially_paid')
      GROUP BY p.id HAVING COUNT(c.id) > 0
      ORDER BY due DESC`);
    // طابور السداد التلقائي: مستحقات اتولدت لوحدها بعد قرار الكليمز
    const dues = q.all(db, `SELECT d.*, cb.batch_no, cb.status AS batch_status, p.name AS provider_name,
        (SELECT COUNT(*) FROM claims c WHERE c.batch_id = cb.id) AS claims_count,
        (SELECT COALESCE(SUM(c.net_payable_piasters - c.paid_piasters), 0) FROM claims c WHERE c.batch_id = cb.id) AS remaining_piasters
      FROM settlement_dues d
      JOIN claim_batches cb ON cb.id = d.batch_id
      JOIN providers p ON p.id = d.provider_id
      WHERE d.status = 'due' ORDER BY d.due_at ASC, d.id ASC LIMIT 50`);
    // نفس أرقام المستحقات من المصدر الواحد — استعلام واحد لكل المقدمين مش استعلام لكل واحد
    const dueTotals = q.all(db, `SELECT c.provider_id,
        COALESCE(SUM(COALESCE(c.net_payable_piasters, 0)), 0) AS net,
        COALESCE(SUM(c.paid_piasters), 0) AS paid,
        COUNT(*) AS invoices
      FROM claims c WHERE c.status <> 'rejected' GROUP BY c.provider_id`);
    const ded = q.all(db, `SELECT provider_id,
        COALESCE(SUM(CASE WHEN status = 'upheld' THEN amount_piasters
                          WHEN status = 'partially_refunded' THEN amount_piasters - COALESCE(refund_piasters, 0)
                          ELSE 0 END), 0) AS notice
      FROM claim_deductions GROUP BY provider_id`);
    const openDues = q.all(db, "SELECT provider_id, COALESCE(SUM(amount_piasters), 0) AS amount FROM settlement_dues WHERE status = 'due' GROUP BY provider_id");
    const byProvider = new Map();
    for (const row of dueTotals) byProvider.set(Number(row.provider_id), { net: Number(row.net), paid: Number(row.paid), invoices: Number(row.invoices), notice: 0, open: 0 });
    for (const row of ded) { const hit = byProvider.get(Number(row.provider_id)); if (hit) hit.notice = Number(row.notice); }
    for (const row of openDues) { const hit = byProvider.get(Number(row.provider_id)); if (hit) hit.open = Number(row.amount); }
    const duesByProvider = dueByProvider.map((row) => {
      const hit = byProvider.get(Number(row.id)) || { net: 0, paid: 0, invoices: 0, notice: 0, open: 0 };
      return { ...row, due: hit.net - hit.notice - hit.paid, claims_count: hit.invoices, open_due: hit.open };
    });
    res.render('payments/index', {
      title: 'Payments',
      dues, duesByProvider, batches, payments, totals: totals || {}, providers: providerOptions(),
      providerId, openClaims, dueByProvider: duesByProvider, METHODS, CLAIM_LABEL,
      batchBrief: providerId ? providerBatchBrief(db, providerId) : null,
      canPay: req.user.role === 'claims',
    });
  });


  // ===== سداد المستحق الآلي: المطالبة المجمعة كلها بتتدفع مرة واحدة =====
  r.post('/dues/:id/pay', requirePerm('payments', 'create'), (req, res) => {
    if (req.user.role !== 'claims') throw new HttpError(403, 'Recording payments requires the Claims permission.');
    const dueId = id(req.params.id, { field: 'payment due' });
    const due = q.get(db, 'SELECT * FROM settlement_dues WHERE id = ?', dueId);
    if (!due) throw new HttpError(404, 'The payment due does not exist.');
    if (String(due.status) !== 'due') throw new HttpError(409, 'This consolidated claim is already paid.');
    const batch = q.get(db, 'SELECT * FROM claim_batches WHERE id = ?', due.batch_id);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    const method = oneOf(req.body.method, Object.keys(METHODS), { field: 'payment method' });
    const reference = String(req.body.reference || '').trim().slice(0, 100) || null;
    const note = String(req.body.note || '').trim().slice(0, 300) || null;
    const waiting = unconfirmedClaims(db, due.batch_id);
    if (waiting.length) {
      throw new HttpError(409, `لا يمكن سداد المطالبة المجمعة: ${waiting.length} خدمة لسه مستنية تأكيد المشترك.`);
    }
    const claims = q.all(db, `SELECT * FROM claims WHERE batch_id = ? AND net_payable_piasters > paid_piasters
                              ORDER BY batch_position, id`, due.batch_id);
    if (!claims.length) throw new HttpError(409, 'Nothing is left to pay on this consolidated claim.');

    const result = tx(db, () => {
      const total = claims.reduce((sum, c) => sum + (Number(c.net_payable_piasters) - Number(c.paid_piasters)), 0);
      const ins = q.run(db, `INSERT INTO payment_batches
        (batch_no, provider_id, method, reference, note, total_piasters, claims_count, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
      'TMP-' + Date.now(), batch.provider_id, method, reference, note, total, claims.length, req.user.id, nowIso());
      const batchNo = `PAY-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE payment_batches SET batch_no = ? WHERE id = ?', batchNo, ins.lastId);
      for (const c of claims) {
        const remaining = Number(c.net_payable_piasters) - Number(c.paid_piasters);
        q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, batch_id, created_by, created_at)
                   VALUES (?,?,?,?,?,?,?,?)`, c.id, remaining, method, reference, note, ins.lastId, req.user.id, nowIso());
        q.run(db, "UPDATE claims SET paid_piasters = ?, status = 'paid', updated_at = ? WHERE id = ?",
          Number(c.paid_piasters) + remaining, nowIso(), c.id);
      }
      q.run(db, "UPDATE settlement_dues SET status = 'paid', paid_at = ?, paid_by = ?, note = ? WHERE id = ?",
        nowIso(), req.user.id, reference, due.id);
      refreshBatchTotals(db, due.batch_id);
      notifyProvider(db, batch.provider_id, {
        title: `السداد اتنفذ على ${batch.batch_no}`,
        body: `اتحول ${(total / 100).toFixed(2)} EGP (${METHODS[method]}) على المطالبة المجمعة.`,
        link: '/settlement',
      });
      audit(db, req.user.id, 'settlement_due.paid', 'settlement_due', due.id, { batch_no: batch.batch_no, total });
      return { total, batchNo };
    });
    setFlash(db, req, `تم سداد المطالبة المجمعة ${batch.batch_no} بمبلغ ${(result.total / 100).toFixed(2)} EGP.`);
    res.redirect(303, '/payments');
  });

  r.post('/batch', requirePerm('payments', 'create'), (req, res) => {
    if (req.user.role !== 'claims') throw new HttpError(403, 'Recording payments requires the Claims permission.');
    const providerId = id(req.body.provider_id, { field: 'provider' });
    const method = oneOf(req.body.method, Object.keys(METHODS), { field: 'payment method' });
    const reference = String(req.body.reference || '').trim().slice(0, 100) || null;
    const note = String(req.body.note || '').trim().slice(0, 300) || null;
    const raw = req.body.claim_ids;
    const ids = (Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) throw new HttpError(400, 'Select at least one claim.');

    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
    if (!provider) throw new HttpError(404, 'Provider not found.');

    const result = tx(db, () => {
      const claims = ids.map((cid) => q.get(db, 'SELECT * FROM claims WHERE id = ?', cid));
      for (const c of claims) {
        if (!c) throw new HttpError(404, 'A selected claim does not exist.');
        if (Number(c.provider_id) !== Number(providerId)) throw new HttpError(400, msgFor(req)('Claim {no} does not belong to the selected provider.', { no: c.claim_no }));
        if (!['calculated', 'partially_paid'].includes(c.status)) throw new HttpError(409, msgFor(req)('Claim {no} is not ready for payment.', { no: c.claim_no }));
        if (Number(c.net_payable_piasters) <= Number(c.paid_piasters)) throw new HttpError(409, msgFor(req)('Claim {no} is fully paid.', { no: c.claim_no }));
        if (c.batch_id && unconfirmedClaims(db, c.batch_id).length) {
          throw new HttpError(409, `لا يمكن سداد مطالبة في دفعة فيها خدمة لسه مستنية تأكيد المشترك (${c.claim_no}).`);
        }
      }

      const total = claims.reduce((sum, c) => sum + (Number(c.net_payable_piasters) - Number(c.paid_piasters)), 0);
      const placeholder = 'TMP-' + Date.now();
      const ins = q.run(db, `INSERT INTO payment_batches
        (batch_no, provider_id, method, reference, note, total_piasters, claims_count, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
      placeholder, providerId, method, reference, note, total, claims.length, req.user.id, nowIso());
      const batchNo = `PAY-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE payment_batches SET batch_no = ? WHERE id = ?', batchNo, ins.lastId);

      for (const c of claims) {
        const remaining = Number(c.net_payable_piasters) - Number(c.paid_piasters);
        q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, batch_id, created_by, created_at)
                   VALUES (?,?,?,?,?,?,?,?)`,
        c.id, remaining, method, reference, note, ins.lastId, req.user.id, nowIso());
        const paid = Number(c.paid_piasters) + remaining;
        const status = paid >= Number(c.net_payable_piasters) ? 'paid' : 'partially_paid';
        q.run(db, 'UPDATE claims SET paid_piasters = ?, status = ?, updated_at = ? WHERE id = ?', paid, status, nowIso(), c.id);
        notify(db, c.member_id, {
          title: `Payment on your claim ${c.claim_no}`,
          body: `A payment of ${(remaining / 100).toFixed(2)} EGP (${METHODS[method]}) was recorded in batch ${batchNo}.`,
          link: '/member/claims',
        });
      }

      notifyProvider(db, providerId, {
        title: `Payment batch ${batchNo}`,
        body: `A payment of ${(total / 100).toFixed(2)} EGP was recorded across ${claims.length} claim(s) (${METHODS[method]}).`,
        link: '/portal/payments',
      });
      audit(db, req.user.id, 'payment.batch', 'payment_batch', ins.lastId,
        { batchNo, providerId, total, claims: claims.map((c) => c.claim_no) });
      return { id: ins.lastId, batchNo, total, count: claims.length };
    });

    setFlash(db, req, msgFor(req)('Payment {batch} recorded: {total} EGP across {count} claim(s).', { batch: result.batchNo, total: (result.total / 100).toFixed(2), count: result.count }));
    res.redirect(303, `/payments/${result.id}`);
  });

  r.get('/:id', (req, res) => {
    const bid = id(req.params.id, { field: 'payment' });
    const batch = q.get(db, `SELECT b.*, p.name AS provider_name, u.full_name AS by_name
                             FROM payment_batches b
                             JOIN providers p ON p.id = b.provider_id
                             LEFT JOIN users u ON u.id = b.created_by
                             WHERE b.id = ?`, bid);
    if (!batch) throw new HttpError(404, 'Payment not found.');
    const items = q.all(db, `SELECT pm.*, c.claim_no, c.net_payable_piasters, c.paid_piasters, s.name AS service_name, m.full_name AS member_name
                             FROM payments pm
                             JOIN claims c ON c.id = pm.claim_id
                             JOIN services s ON s.id = c.service_id
                             JOIN users m ON m.id = c.member_id
                             WHERE pm.batch_id = ?
                             ORDER BY pm.id`, bid);
    res.render('payments/batch', { title: batch.batch_no, batch, items, METHODS });
  });

  return r;
}
