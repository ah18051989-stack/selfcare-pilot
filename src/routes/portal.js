import express from 'express';
import { q } from '../db/index.js';
import { requireProvider } from '../lib/auth.js';
import { providerScope, priceListFor, PROVIDER_TYPES, PRICE_SOURCE_LABEL } from '../lib/pricing.js';
import { id, HttpError } from '../lib/validate.js';
import { docsFor } from './documents.js';

const STATUS_LABEL = {
  pending: 'قيد المراجعة',
  approved: 'تمت الموافقة',
  rejected: 'مرفوض',
  documents_requested: 'مطلوب مستندات',
};

const CLAIM_LABEL = {
  received: 'بانتظار التسعير',
  calculated: 'محسوبة',
  partially_paid: 'مسددة جزئيًا',
  paid: 'مسددة بالكامل',
  rejected: 'مرفوضة',
};

// بوابة مقدم الخدمة: المستشفى بيشوف حالاته وحالات الأطباء التابعين له، والطبيب بيشوف حالاته بس
export default function portalRoutes(db) {
  const r = express.Router();
  r.use(requireProvider);

  const marks = (ids) => ids.map(() => '?').join(',');

  const context = (req) => {
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', req.user.provider_id);
    const scope = providerScope(db, req.user.provider_id);
    const children = q.all(db, 'SELECT * FROM providers WHERE parent_id = ? ORDER BY name', req.user.provider_id);
    const parent = provider.parent_id ? q.get(db, 'SELECT * FROM providers WHERE id = ?', provider.parent_id) : null;
    return { provider, scope, children, parent };
  };

  r.get('/', (req, res) => {
    const { provider, scope, children, parent } = context(req);
    const m = marks(scope);
    const stats = q.get(db, `SELECT
        (SELECT COUNT(*) FROM approval_requests WHERE provider_id IN (${m}) AND status IN ('pending','documents_requested')) AS open_requests,
        (SELECT COUNT(*) FROM approval_requests WHERE provider_id IN (${m}) AND status = 'approved') AS approved,
        (SELECT COUNT(*) FROM approval_requests WHERE provider_id IN (${m})) AS total_requests,
        (SELECT COUNT(*) FROM claims WHERE provider_id IN (${m}) AND status = 'received') AS claims_new,
        (SELECT COUNT(*) FROM claims WHERE provider_id IN (${m}) AND status IN ('calculated','partially_paid')) AS claims_open,
        (SELECT COALESCE(SUM(net_payable_piasters), 0) FROM claims WHERE provider_id IN (${m}) AND status <> 'rejected') AS net_total,
        (SELECT COALESCE(SUM(paid_piasters), 0) FROM claims WHERE provider_id IN (${m})) AS paid_total,
        (SELECT COALESCE(SUM(net_payable_piasters - paid_piasters), 0) FROM claims WHERE provider_id IN (${m}) AND status IN ('calculated','partially_paid')) AS due_total
      `, ...scope, ...scope, ...scope, ...scope, ...scope, ...scope, ...scope, ...scope);
    const requests = q.all(db, `SELECT ar.*, s.name AS service_name, m.full_name AS member_name, m.employee_no,
                                       p.name AS provider_name
                                FROM approval_requests ar
                                JOIN services s ON s.id = ar.service_id
                                JOIN users m ON m.id = ar.member_id
                                JOIN providers p ON p.id = ar.provider_id
                                WHERE ar.provider_id IN (${m})
                                ORDER BY ar.created_at DESC, ar.id DESC LIMIT 6`, ...scope);
    const claims = q.all(db, `SELECT c.*, s.name AS service_name, m.full_name AS member_name, p.name AS provider_name
                              FROM claims c
                              JOIN services s ON s.id = c.service_id
                              JOIN users m ON m.id = c.member_id
                              JOIN providers p ON p.id = c.provider_id
                              WHERE c.provider_id IN (${m})
                              ORDER BY c.created_at DESC, c.id DESC LIMIT 6`, ...scope);
    const prices = priceListFor(db, provider.id);
    const appointments = q.all(db, `SELECT a.*, u.full_name AS member_name, s.name AS service_name
                                    FROM appointments a
                                    JOIN users u ON u.id = a.member_id
                                    LEFT JOIN services s ON s.id = a.service_id
                                    WHERE a.provider_id IN (${m})
                                    ORDER BY a.scheduled_at DESC LIMIT 10`, ...scope);
    res.render('portal/dashboard', {
      title: 'بوابة مقدم الخدمة',
      provider, parent, children, stats: stats || {}, requests, claims, prices, appointments,
      STATUS_LABEL, CLAIM_LABEL, PROVIDER_TYPES,
      ownPriceCount: prices.filter((p) => p.own).length,
    });
  });

  r.get('/requests', (req, res) => {
    const { provider, scope } = context(req);
    const tab = ['open', 'decided', 'all'].includes(String(req.query.tab)) ? String(req.query.tab) : 'open';
    const where = tab === 'open' ? "ar.status IN ('pending','documents_requested')"
      : tab === 'decided' ? "ar.status IN ('approved','rejected')" : '1 = 1';
    const m = marks(scope);
    const rows = q.all(db, `SELECT ar.*, s.name AS service_name, s.code AS service_code,
                                   m.full_name AS member_name, m.employee_no, p.name AS provider_name,
                                   c.claim_no
                            FROM approval_requests ar
                            JOIN services s ON s.id = ar.service_id
                            JOIN users m ON m.id = ar.member_id
                            JOIN providers p ON p.id = ar.provider_id
                            LEFT JOIN claims c ON c.approval_request_id = ar.id
                            WHERE ar.provider_id IN (${m}) AND ${where}
                            ORDER BY CASE WHEN ar.status IN ('pending','documents_requested') THEN 0 ELSE 1 END,
                                     ar.created_at DESC, ar.id DESC
                            LIMIT 200`, ...scope);
    const counts = q.get(db, `SELECT
        SUM(CASE WHEN status IN ('pending','documents_requested') THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
        FROM approval_requests WHERE provider_id IN (${m})`, ...scope);
    res.render('portal/requests', {
      title: 'طلبات الموافقة', provider, rows, tab, counts: counts || {}, STATUS_LABEL,
    });
  });

  r.get('/requests/:id', (req, res) => {
    const { provider, scope } = context(req);
    const rid = id(req.params.id, { field: 'الطلب' });
    const m = marks(scope);
    const row = q.get(db, `SELECT ar.*, s.name AS service_name, s.code AS service_code,
                                  COALESCE(ar.unit_price_piasters, s.contract_price_piasters) AS contract_price_piasters,
                                  s.patient_share_bps, s.patient_share_cap_piasters,
                                  m.full_name AS member_name, m.employee_no, p.name AS provider_name,
                                  c.claim_no, c.status AS claim_status
                           FROM approval_requests ar
                           JOIN services s ON s.id = ar.service_id
                           JOIN users m ON m.id = ar.member_id
                           JOIN providers p ON p.id = ar.provider_id
                           LEFT JOIN claims c ON c.approval_request_id = ar.id
                           WHERE ar.id = ? AND ar.provider_id IN (${m})`, rid, ...scope);
    if (!row) throw new HttpError(404, 'الطلب غير موجود أو مش تابع لمقدم الخدمة ده.');
    res.render('portal/request-detail', {
      title: row.request_no, provider, request: row, STATUS_LABEL,
      docs: docsFor(db, 'request', rid),
      docEntity: { type: 'request', id: rid, back: `/portal/requests/${rid}` },
      canUpload: true, canRequest: false, canReview: false,
    });
  });

  r.get('/claims', (req, res) => {
    const { provider, scope } = context(req);
    const allowed = ['all', 'received', 'calculated', 'partially_paid', 'paid', 'rejected'];
    const tab = allowed.includes(String(req.query.tab)) ? String(req.query.tab) : 'all';
    const where = tab === 'all' ? '1 = 1' : 'c.status = ?';
    const params = tab === 'all' ? [...scope] : [...scope, tab];
    const m = marks(scope);
    const rows = q.all(db, `SELECT c.*, s.name AS service_name, m.full_name AS member_name, p.name AS provider_name,
                                   ar.request_no
                            FROM claims c
                            JOIN services s ON s.id = c.service_id
                            JOIN users m ON m.id = c.member_id
                            JOIN providers p ON p.id = c.provider_id
                            JOIN approval_requests ar ON ar.id = c.approval_request_id
                            WHERE c.provider_id IN (${m}) AND ${where}
                            ORDER BY CASE c.status WHEN 'received' THEN 0 WHEN 'calculated' THEN 1
                                     WHEN 'partially_paid' THEN 2 ELSE 3 END, c.created_at DESC, c.id DESC
                            LIMIT 200`, ...params);
    const totals = q.get(db, `SELECT
        SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END) AS received,
        SUM(CASE WHEN status IN ('calculated','partially_paid') THEN 1 ELSE 0 END) AS open_count,
        COALESCE(SUM(CASE WHEN status <> 'rejected' THEN net_payable_piasters ELSE 0 END), 0) AS net_total,
        COALESCE(SUM(paid_piasters), 0) AS paid_total
        FROM claims WHERE provider_id IN (${m})`, ...scope);
    res.render('portal/claims', {
      title: 'مطالباتي', provider, rows, tab, totals: totals || {}, CLAIM_LABEL,
    });
  });

  r.get('/claims/:id', (req, res) => {
    const { provider, scope } = context(req);
    const cid = id(req.params.id, { field: 'المطالبة' });
    const m = marks(scope);
    const claim = q.get(db, `SELECT c.*, s.name AS service_name, s.code AS service_code,
                                    COALESCE(c.unit_price_piasters, s.contract_price_piasters) AS contract_price_piasters,
                                    s.patient_share_bps, s.admin_fee_bps,
                                    m.full_name AS member_name, m.employee_no, p.name AS provider_name,
                                    ar.request_no, ar.medical_recommendation
                             FROM claims c
                             JOIN services s ON s.id = c.service_id
                             JOIN users m ON m.id = c.member_id
                             JOIN providers p ON p.id = c.provider_id
                             JOIN approval_requests ar ON ar.id = c.approval_request_id
                             WHERE c.id = ? AND c.provider_id IN (${m})`, cid, ...scope);
    if (!claim) throw new HttpError(404, 'المطالبة غير موجودة أو مش تابعة لمقدم الخدمة ده.');
    const payments = q.all(db, `SELECT pm.* FROM payments pm WHERE pm.claim_id = ? ORDER BY pm.created_at DESC, pm.id DESC`, cid);
    const remaining = Math.max(0, Number(claim.net_payable_piasters) - Number(claim.paid_piasters));
    res.render('portal/claim-detail', {
      title: claim.claim_no, provider, claim, payments, remaining, CLAIM_LABEL,
      METHODS: { bank_transfer: 'تحويل بنكي', cheque: 'شيك', cash: 'نقدي' },
      docs: docsFor(db, 'claim', cid),
      docEntity: { type: 'claim', id: cid, back: `/portal/claims/${cid}` },
      canUpload: true, canRequest: false, canReview: false,
    });
  });

  r.get('/payments', (req, res) => {
    const { provider, scope } = context(req);
    const m = marks(scope);
    const batches = q.all(db, `SELECT b.* FROM payment_batches b
                               WHERE b.provider_id IN (${m})
                               ORDER BY b.created_at DESC, b.id DESC LIMIT 40`, ...scope);
    const payments = q.all(db, `SELECT pm.*, c.claim_no, s.name AS service_name, b.batch_no
                                FROM payments pm
                                JOIN claims c ON c.id = pm.claim_id
                                JOIN services s ON s.id = c.service_id
                                LEFT JOIN payment_batches b ON b.id = pm.batch_id
                                WHERE c.provider_id IN (${m})
                                ORDER BY pm.created_at DESC, pm.id DESC LIMIT 100`, ...scope);
    const totals = q.get(db, `SELECT
        COALESCE((SELECT SUM(paid_piasters) FROM claims WHERE provider_id IN (${m})), 0) AS paid_total,
        COALESCE((SELECT SUM(net_payable_piasters) FROM claims WHERE provider_id IN (${m}) AND status <> 'rejected'), 0) AS net_total,
        COALESCE((SELECT SUM(net_payable_piasters - paid_piasters) FROM claims WHERE provider_id IN (${m}) AND status IN ('calculated','partially_paid')), 0) AS due_total,
        (SELECT COUNT(*) FROM payment_batches WHERE provider_id IN (${m})) AS batches_count
      `, ...scope, ...scope, ...scope, ...scope);
    res.render('portal/payments', {
      title: 'الدفعات', provider, batches, payments, totals: totals || {},
      METHODS: { bank_transfer: 'تحويل بنكي', cheque: 'شيك', cash: 'نقدي' },
    });
  });

  r.get('/prices', (req, res) => {
    const { provider, parent, children } = context(req);
    const rows = priceListFor(db, provider.id);
    const inherited = parent ? priceListFor(db, parent.id).filter((p) => p.own) : [];
    res.render('portal/prices', {
      title: 'قائمة الأسعار', provider, parent, children, rows, inherited,
      PRICE_SOURCE_LABEL, PROVIDER_TYPES,
    });
  });

  return r;
}
