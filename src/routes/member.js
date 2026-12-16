import crypto from 'node:crypto';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireRole, setFlash } from '../lib/auth.js';
import { notifyRole, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, computeClaim } from '../lib/money.js';
import { text, id, HttpError } from '../lib/validate.js';

const STATUS_LABEL = {
  pending: 'قيد المراجعة',
  approved: 'تمت الموافقة',
  rejected: 'مرفوض',
  documents_requested: 'مطلوب مستندات',
};

export default function memberRoutes(db) {
  const r = express.Router();
  r.use(requireRole('member'));

  r.get('/', (req, res) => {
    const stats = q.get(db, `SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN status = 'documents_requested' THEN 1 ELSE 0 END) AS docs,
        COUNT(*) AS total
      FROM approval_requests WHERE member_id = ?`, req.user.id);
    const requests = q.all(db, `
      SELECT ar.*, s.name AS service_name, s.code AS service_code, p.name AS provider_name,
             c.claim_no, c.status AS claim_status, c.patient_share_piasters, c.net_payable_piasters
      FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      JOIN providers p ON p.id = ar.provider_id
      LEFT JOIN claims c ON c.approval_request_id = ar.id
      WHERE ar.member_id = ?
      ORDER BY ar.created_at DESC, ar.id DESC`, req.user.id);
    res.render('member/dashboard', {
      title: 'طلباتي',
      stats: stats || {},
      requests,
      STATUS_LABEL,
    });
  });

  r.get('/requests/new', (req, res) => {
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    const providers = q.all(db, 'SELECT * FROM providers WHERE active = 1 ORDER BY name');
    res.render('member/new-request', { title: 'طلب موافقة جديد', services, providers, error: null, form: {} });
  });

  r.post('/requests', (req, res) => {
    const render = (error) => res.status(400).render('member/new-request', {
      title: 'طلب موافقة جديد',
      services: q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name'),
      providers: q.all(db, 'SELECT * FROM providers WHERE active = 1 ORDER BY name'),
      error,
      form: req.body,
    });

    let serviceId; let providerId; let recommendation; let estimated;
    try {
      serviceId = id(req.body.service_id, { field: 'نوع الخدمة' });
      providerId = id(req.body.provider_id, { field: 'مقدم الخدمة' });
      recommendation = text(req.body.medical_recommendation, { field: 'التوصية الطبية', max: 1000, min: 5 });
      estimated = parseAmountToPiasters(req.body.estimated_amount);
      if (!estimated) throw new HttpError(400, 'المبلغ التقديري غير صحيح (مثال: 1200 أو 1200.50).');
    } catch (err) {
      return render(err.message);
    }

    const service = q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', serviceId);
    if (!service) return render('نوع الخدمة غير متاح.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ? AND active = 1', providerId);
    if (!provider) return render('مقدم الخدمة غير متاح.');

    const estimate = computeClaim({
      invoicePiasters: estimated,
      contractPricePiasters: service.contract_price_piasters,
      patientShareBps: service.patient_share_bps,
      patientShareCapPiasters: service.patient_share_cap_piasters,
      adminFeeBps: service.admin_fee_bps,
    });

    const created = tx(db, () => {
      const placeholder = 'TMP-' + crypto.randomUUID();
      const ins = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation,
         estimated_amount_piasters, patient_share_estimate_piasters, status, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,'pending',?,?)`,
      placeholder, req.user.id, serviceId, providerId, recommendation,
      estimated, estimate.patientShare, nowIso(), nowIso());
      const no = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE approval_requests SET request_no = ? WHERE id = ?', no, ins.lastId);
      audit(db, req.user.id, 'request.created', 'approval_request', ins.lastId, { request_no: no, estimated });
      notifyRole(db, 'approvals', {
        title: 'طلب موافقة جديد',
        body: `${req.user.full_name} قدّم طلب ${no} — ${service.name} عند ${provider.name}.`,
        link: `/approvals/${ins.lastId}`,
      });
      return { id: ins.lastId, no };
    });

    setFlash(db, req, `تم إرسال الطلب ${created.no} للمراجعة.`);
    res.redirect(303, `/member/requests/${created.id}`);
  });

  r.get('/requests/:id', (req, res) => {
    const rid = id(req.params.id, { field: 'الطلب' });
    const row = q.get(db, `
      SELECT ar.*, s.name AS service_name, s.code AS service_code, s.contract_price_piasters,
             s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps,
             p.name AS provider_name, p.type AS provider_type,
             u.full_name AS decided_by_name,
             c.id AS claim_id, c.claim_no, c.status AS claim_status, c.patient_share_piasters,
             c.net_payable_piasters, c.paid_piasters, c.invoice_amount_piasters
      FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      JOIN providers p ON p.id = ar.provider_id
      LEFT JOIN users u ON u.id = ar.decided_by
      LEFT JOIN claims c ON c.approval_request_id = ar.id
      WHERE ar.id = ? AND ar.member_id = ?`, rid, req.user.id);
    if (!row) throw new HttpError(404, 'الطلب غير موجود.');
    res.render('member/request-detail', { title: row.request_no, request: row, STATUS_LABEL });
  });

  r.get('/claims', (req, res) => {
    const claims = q.all(db, `
      SELECT c.*, s.name AS service_name, p.name AS provider_name
      FROM claims c
      JOIN services s ON s.id = c.service_id
      JOIN providers p ON p.id = c.provider_id
      WHERE c.member_id = ?
      ORDER BY c.created_at DESC, c.id DESC`, req.user.id);
    res.render('member/claims', { title: 'مطالباتي', claims });
  });

  return r;
}
