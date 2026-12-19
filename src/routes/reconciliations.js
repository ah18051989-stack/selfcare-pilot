// التسوية السنوية على جانب الشبكة الطبية: مرة كل سنة لكل مقدم خدمة
import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { id, HttpError } from '../lib/validate.js';
import { providerRates, bpsOf } from '../lib/settlement.js';

// لقطة أرقام السنة لمقدم خدمة: من المطالبات المعتمدة + نسب العقد + الاستقطاعات المؤكدة
export function yearSnapshot(db, providerId, year) {
  const sums = q.get(db, `SELECT COUNT(*) AS claims_count,
      COALESCE(SUM(COALESCE(invoice_amount_piasters, unit_price_piasters, 0)), 0) AS gross,
      COALESCE(SUM(discount_piasters), 0) AS discount,
      COALESCE(SUM(patient_share_piasters), 0) AS copay,
      COALESCE(SUM(net_payable_piasters), 0) AS net,
      COALESCE(SUM(paid_piasters), 0) AS paid
    FROM claims WHERE provider_id = ? AND status <> 'rejected' AND substr(COALESCE(created_at, ''), 1, 4) = ?`,
  providerId, String(year)) || {};
  const rates = providerRates(db, providerId);
  const net = Number(sums.net || 0);
  const adminFee = bpsOf(net, rates.adminFeeBps);
  const tax = bpsOf(net, rates.taxBps);
  const payable = Math.max(0, net - adminFee - tax);
  const deductions = Number(q.get(db, `SELECT COALESCE(SUM(CASE WHEN status = 'upheld' THEN amount_piasters
                                    WHEN status = 'partially_refunded' THEN amount_piasters - refund_piasters ELSE 0 END), 0) AS s
                                 FROM claim_deductions WHERE provider_id = ? AND substr(COALESCE(created_at, ''), 1, 4) = ?`,
  providerId, String(year))?.s || 0);
  return {
    claims_count: Number(sums.claims_count || 0),
    gross: Number(sums.gross || 0),
    discount: Number(sums.discount || 0),
    copay: Number(sums.copay || 0),
    net,
    admin_fee: adminFee,
    tax,
    payable,
    paid: Number(sums.paid || 0),
    deductions,
    balance: payable - Number(sums.paid || 0) - deductions,
  };
}

export default function reconciliationRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requirePerm('network', 'view'));

  r.get('/', (req, res) => {
    const rows = q.all(db, `SELECT pr.*, p.name AS provider_name, u.full_name AS closed_by_name
                            FROM provider_reconciliations pr
                            JOIN providers p ON p.id = pr.provider_id
                            LEFT JOIN users u ON u.id = pr.closed_by
                            ORDER BY pr.year DESC, p.name`);
    res.render('reconciliations/index', {
      title: 'Annual reconciliation',
      rows,
      providers: q.all(db, 'SELECT id, name FROM providers WHERE active = 1 ORDER BY name'),
      currentYear: new Date().getFullYear(),
    });
  });

  // التسوية بتتعمل مرة واحدة لكل مقدم في السنة
  r.post('/', requirePerm('network', 'edit'), (req, res) => {
    const providerId = id(req.body.provider_id, { field: 'provider' });
    const year = Number(String(req.body.year || '').trim());
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new HttpError(400, 'The year is not valid.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
    if (!provider) throw new HttpError(404, 'Provider not found.');
    const existing = q.get(db, 'SELECT * FROM provider_reconciliations WHERE provider_id = ? AND year = ?', providerId, year);
    if (existing) throw new HttpError(409, msgFor(req)('A reconciliation for {provider} in {year} already exists.', { provider: provider.name, year }));
    const s = yearSnapshot(db, providerId, year);
    const note = String(req.body.note || '').trim().slice(0, 500) || null;
    const ins = q.run(db, `INSERT INTO provider_reconciliations
      (provider_id, year, status, gross_piasters, discount_piasters, patient_share_piasters, net_piasters,
       admin_fee_piasters, tax_piasters, payable_piasters, paid_piasters, deductions_piasters, balance_piasters,
       claims_count, note, created_by, created_at)
      VALUES (?,?, 'open', ?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    providerId, year, s.gross, s.discount, s.copay, s.net, s.admin_fee, s.tax, s.payable, s.paid, s.deductions, s.balance,
    s.claims_count, note, req.user.id, nowIso());
    audit(db, req.user.id, 'reconciliation.created', 'provider_reconciliation', ins.lastId, { provider_id: providerId, year });
    setFlash(db, req, msgFor(req)('Reconciliation created for {provider} — {year}.', { provider: provider.name, year }));
    res.redirect(303, `/reconciliations/${ins.lastId}`);
  });

  r.get('/:id', (req, res) => {
    const row = q.get(db, `SELECT pr.*, p.name AS provider_name, u.full_name AS created_by_name, cu.full_name AS closed_by_name
                           FROM provider_reconciliations pr
                           JOIN providers p ON p.id = pr.provider_id
                           LEFT JOIN users u ON u.id = pr.created_by
                           LEFT JOIN users cu ON cu.id = pr.closed_by
                           WHERE pr.id = ?`, id(req.params.id, { field: 'reconciliation' }));
    if (!row) throw new HttpError(404, 'Reconciliation not found.');
    res.render('reconciliations/detail', { title: `${row.provider_name} — ${row.year}`, row });
  });

  r.post('/:id/close', requirePerm('network', 'edit'), (req, res) => {
    const rid = id(req.params.id, { field: 'reconciliation' });
    const row = q.get(db, 'SELECT * FROM provider_reconciliations WHERE id = ?', rid);
    if (!row) throw new HttpError(404, 'Reconciliation not found.');
    if (String(row.status) === 'closed') throw new HttpError(409, 'This reconciliation is already closed.');
    q.run(db, "UPDATE provider_reconciliations SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?", req.user.id, nowIso(), rid);
    audit(db, req.user.id, 'reconciliation.closed', 'provider_reconciliation', rid, { year: row.year });
    setFlash(db, req, msgFor(req)('Reconciliation closed.'));
    res.redirect(303, `/reconciliations/${rid}`);
  });

  return r;
}
