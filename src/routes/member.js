import crypto from 'node:crypto';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { notifyRole, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, computeClaim } from '../lib/money.js';
import { effectivePrice, priceMatrix, providerLabel } from '../lib/pricing.js';
import { docsFor } from './documents.js';
import { findApplicable, consumeAuth, createClaimForRequest, authState, authStateLabel } from '../lib/preauth.js';
import { text, id, HttpError } from '../lib/validate.js';
import { nextServiceCode } from '../lib/codes.js';

const STATUS_LABEL = {
  pending: 'قيد المراجعة',
  approved: 'تمت الموافقة',
  rejected: 'مرفوض',
  documents_requested: 'مطلوب مستندات',
};

export default function memberRoutes(db) {
  const r = express.Router();
  r.use(requireRole('member'));
  r.use(requirePerm('requests', 'view'));

  r.get('/', (req, res) => {
    const stats = q.get(db, `SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN status = 'documents_requested' THEN 1 ELSE 0 END) AS docs,
        COUNT(*) AS total
      FROM approval_requests WHERE member_id = ?`, req.user.id);
    const requests = q.all(db, `
      SELECT ar.*, ar.service_code AS svc_code, s.name AS service_name, s.code AS service_code, p.name AS provider_name,
             c.claim_no, c.status AS claim_status, c.patient_share_piasters, c.net_payable_piasters
      FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      JOIN providers p ON p.id = ar.provider_id
      LEFT JOIN claims c ON c.approval_request_id = ar.id
      WHERE ar.member_id = ?
      ORDER BY ar.created_at DESC, ar.id DESC`, req.user.id);
    const totals = q.get(db, `SELECT
        COALESCE(SUM(c.patient_share_piasters), 0) AS my_share,
        COALESCE(SUM(c.paid_piasters), 0) AS paid
      FROM claims c WHERE c.member_id = ?`, req.user.id);
    const auths = q.all(db, `SELECT pa.*, p.name AS provider_name, GROUP_CONCAT(s.name, '، ' ORDER BY s.name) AS service_names
                             FROM pre_authorizations pa
                             LEFT JOIN providers p ON p.id = pa.provider_id
                             LEFT JOIN pre_authorization_services ps ON ps.auth_id = pa.id
                             LEFT JOIN services s ON s.id = ps.service_id
                             WHERE pa.member_id = ?
                             GROUP BY pa.id, p.name ORDER BY pa.valid_to DESC LIMIT 10`, req.user.id);
    const appointments = q.all(db, `SELECT a.*, p.name AS provider_name, s.name AS service_name
                                    FROM appointments a
                                    JOIN providers p ON p.id = a.provider_id
                                    LEFT JOIN services s ON s.id = a.service_id
                                    WHERE a.member_id = ? ORDER BY a.scheduled_at DESC LIMIT 10`, req.user.id);
    res.render('member/dashboard', {
      title: 'طلباتي',
      stats: stats || {},
      totals: totals || {},
      requests,
      appointments,
      preAuths: auths.map((a) => ({ ...a, state: authState(a) })),
      authStateLabel,
      tabLinks: { requests: '/member', preauth: '/preauth' },
      activeTab: 'requests',
      STATUS_LABEL,
    });
  });

  const myAuths = (memberId) => q.all(db, `SELECT pa.*, p.name AS provider_name,
                                                 GROUP_CONCAT(s.name, '، ' ORDER BY s.name) AS service_names
                                          FROM pre_authorizations pa
                                          LEFT JOIN providers p ON p.id = pa.provider_id
                                          LEFT JOIN pre_authorization_services ps ON ps.auth_id = pa.id
                                          LEFT JOIN services s ON s.id = ps.service_id
                                          WHERE pa.member_id = ? AND pa.status = 'active'
                                          GROUP BY pa.id, p.name ORDER BY pa.valid_to ASC`, memberId)
    .map((a) => ({ ...a, state: authState(a) }))
    .filter((a) => a.state === 'active');

  const formData = () => {
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    const providers = q.all(db, `SELECT * FROM providers WHERE active = 1 ORDER BY
        CASE type WHEN 'hospital' THEN 0 WHEN 'clinic' THEN 1 WHEN 'scan' THEN 2 WHEN 'lab' THEN 3 WHEN 'pharmacy' THEN 4 ELSE 5 END, name`);
    return { services, providers, matrix: priceMatrix(db), label: providerLabel };
  };

  // قائمة الطلبات: نفس المسار اللي الفورم بيبعت عليه (كان بيرجع 404 لو اتفتح بـ GET)
  r.get('/requests', (req, res) => {
    const stats = q.get(db, `SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN status = 'documents_requested' THEN 1 ELSE 0 END) AS docs,
        COUNT(*) AS total
      FROM approval_requests WHERE member_id = ?`, req.user.id);
    const requests = q.all(db, `
      SELECT ar.*, ar.service_code AS svc_code, s.name AS service_name, p.name AS provider_name
      FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      JOIN providers p ON p.id = ar.provider_id
      WHERE ar.member_id = ?
      ORDER BY ar.created_at DESC, ar.id DESC`, req.user.id);
    res.render('member/requests', { title: 'طلباتي', stats: stats || {}, requests, STATUS_LABEL });
  });

  r.get('/requests/new', (req, res) => {
    const data = formData();
    res.render('member/new-request', {
      title: 'طلب موافقة جديد',
      ...data,
      preAuths: myAuths(req.user.id),
      error: null,
      form: {},
    });
  });

  r.post('/requests', requirePerm('requests', 'create'), (req, res) => {
    const render = (error) => res.status(400).render('member/new-request', {
      title: 'طلب موافقة جديد',
      ...formData(),
      preAuths: myAuths(req.user.id),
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

    // السعر الفعلي: قائمة أسعار مقدم الخدمة (أو المستشفى التابع لها) وإلا سعر التعاقد
    const priceInfo = effectivePrice(db, providerId, serviceId, service.contract_price_piasters);
    const estimate = computeClaim({
      invoicePiasters: estimated,
      contractPricePiasters: priceInfo.price,
      patientShareBps: service.patient_share_bps,
      patientShareCapPiasters: service.patient_share_cap_piasters,
      adminFeeBps: service.admin_fee_bps,
    });

    // موافقة مسبقة سارية تغطي الخدمة دي؟ لو موجودة الطلب بيتوافق فورًا وبيتخصم منها
    const preAuth = findApplicable(db, {
      memberId: req.user.id, serviceId, providerId, amountPiasters: estimated,
    });

    const created = tx(db, () => {
      const placeholder = 'TMP-' + crypto.randomUUID();
      const now = nowIso();
      const ins = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation,
         estimated_amount_piasters, unit_price_piasters, patient_share_estimate_piasters, status,
         decided_at, decision_reason, pre_auth_id, created_by, source, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'member',?,?)`,
      placeholder, req.user.id, serviceId, providerId, recommendation,
      estimated, priceInfo.price, estimate.patientShare,
      preAuth ? 'approved' : 'pending',
      preAuth ? now : null,
      preAuth ? `موافقة مسبقة سارية رقم ${preAuth.auth_no}.` : null,
      preAuth ? preAuth.id : null,
      req.user.id, now, now);
      const no = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE approval_requests SET request_no = ?, service_code = ? WHERE id = ?', no, nextServiceCode(db), ins.lastId);
      audit(db, req.user.id, 'request.created', 'approval_request', ins.lastId,
        { request_no: no, estimated, unitPrice: priceInfo.price, preAuth: preAuth ? preAuth.auth_no : null });

      let claimNo = null;
      if (preAuth) {
        consumeAuth(db, preAuth, estimated);
        const claim = createClaimForRequest(db, {
          requestId: ins.lastId, memberId: req.user.id, providerId, serviceId, unitPrice: priceInfo.price,
        });
        claimNo = claim.claimNo;
        notifyRole(db, 'claims', {
          title: 'مطالبة جديدة من موافقة مسبقة',
          body: `المطالبة ${claimNo} من الطلب ${no} — ${service.name} / ${provider.name}.`,
          link: `/claims/${claim.id}`,
        });
      } else {
        notifyRole(db, 'approvals', {
          title: 'طلب موافقة جديد',
          body: `${req.user.full_name} قدّم طلب ${no} — ${service.name} عند ${provider.name}.`,
          link: `/approvals/${ins.lastId}`,
        });
      }
      notifyProvider(db, providerId, {
        title: preAuth ? `طلب معتمد بموافقة مسبقة ${no}` : 'طلب موافقة جديد لمقدم الخدمة',
        body: preAuth
          ? `طلب ${no} — ${service.name} للمشترك ${req.user.full_name} معتمد بموجب الموافقة ${preAuth.auth_no}.`
          : `طلب ${no} — ${service.name} للمشترك ${req.user.full_name}. بانتظار قرار قسم الموافقات.`,
        link: `/portal/requests/${ins.lastId}`,
      });
      return { id: ins.lastId, no, claimNo };
    });

    setFlash(db, req, created.claimNo
      ? `تم تسجيل الطلب ${created.no} بموجب الموافقة المسبقة، واتولّدت المطالبة ${created.claimNo}.`
      : `تم إرسال الطلب ${created.no} للمراجعة.`);
    res.redirect(303, `/member/requests/${created.id}`);
  });

  r.get('/requests/:id', (req, res) => {
    const rid = id(req.params.id, { field: 'الطلب' });
    const row = q.get(db, `
      SELECT ar.*, ar.service_code AS svc_code, s.name AS service_name, s.code AS service_code,
             COALESCE(ar.unit_price_piasters, s.contract_price_piasters) AS contract_price_piasters,
             s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps,
             p.name AS provider_name, p.type AS provider_type,
             u.full_name AS decided_by_name,
             c.id AS claim_id, c.claim_no, c.status AS claim_status, c.patient_share_piasters,
             c.net_payable_piasters, c.paid_piasters, c.invoice_amount_piasters,
             v.visit_no, v.visit_date
      FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      JOIN providers p ON p.id = ar.provider_id
      LEFT JOIN users u ON u.id = ar.decided_by
      LEFT JOIN claims c ON c.approval_request_id = ar.id
      LEFT JOIN visits v ON v.id = ar.visit_id
      WHERE ar.id = ? AND ar.member_id = ?`, rid, req.user.id);
    if (!row) throw new HttpError(404, 'الطلب غير موجود.');
    res.render('member/request-detail', {
      title: row.request_no, request: row, STATUS_LABEL,
      docs: docsFor(db, 'request', rid),
      docEntity: { type: 'request', id: rid, back: `/member/requests/${rid}` },
      canUpload: true, canRequest: false, canReview: false,
    });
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
