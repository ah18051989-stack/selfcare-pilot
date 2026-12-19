import { msgFor } from '../i18n/index.js';
import crypto from 'node:crypto';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { getIcd10 } from '../db/icd10.js';
import { notify, notifyRole, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { computeClaim } from '../lib/money.js';
import { effectivePrice, PRICE_SOURCE_LABEL } from '../lib/pricing.js';
import { docsFor } from './documents.js';
import { decisionBrief } from '../lib/decision.js';
import { id, oneOf, HttpError } from '../lib/validate.js';

const STATUS_LABEL = {
  pending: 'Under review',
  approved: 'Approved',
  rejected: 'Rejected',
  documents_requested: 'Documents requested',
};

const DECISION = {
  approve: { status: 'approved', label: 'Approve' },
  reject: { status: 'rejected', label: 'Reject' },
  request_documents: { status: 'documents_requested', label: 'Request documents' },
};

const loadRequest = (db, rid) => q.get(db, `
  SELECT ar.*, ar.service_code AS svc_code, s.name AS service_name, s.code AS service_code,
         COALESCE(ar.unit_price_piasters, s.contract_price_piasters) AS contract_price_piasters,
         s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps,
         p.name AS provider_name, p.type AS provider_type,
         m.full_name AS member_name, m.email AS member_email, m.employee_no,
         cb.full_name AS created_by_name, cb.role AS created_by_role,
         u.full_name AS decided_by_name,
         c.id AS claim_id, c.claim_no, c.status AS claim_status,
         v.visit_no, v.id AS visit_id, v.visit_date
  FROM approval_requests ar
  JOIN services s ON s.id = ar.service_id
  JOIN providers p ON p.id = ar.provider_id
  JOIN users m ON m.id = ar.member_id
  LEFT JOIN users u ON u.id = ar.decided_by
  LEFT JOIN users cb ON cb.id = ar.created_by
  LEFT JOIN claims c ON c.approval_request_id = ar.id
  LEFT JOIN visits v ON v.id = ar.visit_id
  WHERE ar.id = ?`, rid);

export default function approvalsRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requireRole('approvals', 'admin'));
  r.use(requirePerm('requests', 'view'));

  // ===== طلبات تعديل السعر =====
  // مقدم الخدمة بيقفل الخدمة بسعر أعلى من التقديري: القرار هنا في إدارة الموافقات الطبية.
  r.get('/price-changes', requirePerm('requests', 'view'), (req, res) => {
    const rows = q.all(db, `SELECT pa.*, ar.request_no, ar.service_code, ar.member_id, ar.provider_id,
                                   s.name AS service_name, m.full_name AS member_name, p.name AS provider_name,
                                   ru.full_name AS requested_by_name, du.full_name AS decided_by_name
                            FROM price_adjustments pa
                            JOIN approval_requests ar ON ar.id = pa.approval_request_id
                            JOIN services s ON s.id = ar.service_id
                            JOIN users m ON m.id = ar.member_id
                            JOIN providers p ON p.id = ar.provider_id
                            LEFT JOIN users ru ON ru.id = pa.requested_by
                            LEFT JOIN users du ON du.id = pa.decided_by
                            ORDER BY CASE pa.status WHEN 'pending' THEN 0 ELSE 1 END, pa.id DESC
                            LIMIT 200`);
    res.render('approvals/price-changes', { title: 'Price changes', rows });
  });

  r.post('/price-changes/:id/decide', requirePerm('requests', 'edit'), (req, res) => {
    const row = q.get(db, 'SELECT * FROM price_adjustments WHERE id = ?', Number(req.params.id));
    if (!row) throw new HttpError(404, 'Price change request not found.');
    if (row.status !== 'pending') {
      setFlash(db, req, 'This price change was already decided.', 'warn');
      return res.redirect('/approvals/price-changes');
    }
    const approve = String(req.body.action) === 'approve';
    tx(db, () => {
      q.run(db, `UPDATE price_adjustments SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`,
        approve ? 'approved' : 'rejected', req.user.id, nowIso(), String(req.body.note || '').slice(0, 300) || null, row.id);
      if (approve) {
        // بعد الموافقة: السعر الجديد هو سعر التعاقد للخدمة، ونصيب المشترك بيتحسب عليه
        const svc = q.get(db, 'SELECT * FROM services WHERE id = (SELECT service_id FROM approval_requests WHERE id = ?)', row.approval_request_id);
        const share = computeClaim({
          invoicePiasters: Number(row.new_piasters),
          contractPricePiasters: Number(row.new_piasters),
          patientShareBps: svc ? svc.patient_share_bps : 0,
          patientShareCapPiasters: svc ? svc.patient_share_cap_piasters : null,
          adminFeeBps: svc ? svc.admin_fee_bps : 0,
        }).patientShare;
        q.run(db, `UPDATE approval_requests
                   SET estimated_amount_piasters = ?, unit_price_piasters = ?, patient_share_estimate_piasters = ?, updated_at = ?
                   WHERE id = ?`, row.new_piasters, row.new_piasters, share, nowIso(), row.approval_request_id);
        audit(db, req.user.id, 'price_change.approved', 'approval_request', row.approval_request_id,
          { old: row.old_piasters, next: row.new_piasters });
      } else {
        audit(db, req.user.id, 'price_change.rejected', 'approval_request', row.approval_request_id, { next: row.new_piasters });
      }
    });
    setFlash(db, req, approve ? 'Price increase approved. The provider can close the service at the new price.'
      : 'Price increase rejected. The service stays at the estimated price.');
    res.redirect('/approvals/price-changes');
  });

  r.get('/', (req, res) => {
    const tab = ['pending', 'decided', 'all'].includes(String(req.query.tab)) ? String(req.query.tab) : 'pending';
    const where = tab === 'pending' ? `ar.status IN ('pending','documents_requested')`
      : tab === 'decided' ? `ar.status IN ('approved','rejected')` : '1 = 1';
    const rows = q.all(db, `
      SELECT ar.*, s.name AS service_name, p.name AS provider_name, p.type AS provider_type,
             m.full_name AS member_name,
             COALESCE(ar.unit_price_piasters, s.contract_price_piasters) AS unit_price
      FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      JOIN providers p ON p.id = ar.provider_id
      JOIN users m ON m.id = ar.member_id
      WHERE ${where}
      ORDER BY CASE WHEN ar.status IN ('pending','documents_requested') THEN 0 ELSE 1 END,
               ar.created_at DESC, ar.id DESC
      LIMIT 200`);
    const counts = q.get(db, `SELECT
        SUM(CASE WHEN status IN ('pending','documents_requested') THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
      FROM approval_requests`);
    res.render('approvals/list', { title: 'Approvals', rows, tab, counts: counts || {}, STATUS_LABEL,
      tabLinks: { requests: '/approvals', preauth: '/preauth' }, activeTab: 'requests' });
  });

  r.get('/:id', (req, res) => {
    const rid = id(req.params.id, { field: 'request' });
    const row = loadRequest(db, rid);
    if (!row) throw new HttpError(404, 'Request not found.');
    const estimate = computeClaim({
      invoicePiasters: row.estimated_amount_piasters,
      contractPricePiasters: row.contract_price_piasters,
      patientShareBps: row.patient_share_bps,
      patientShareCapPiasters: row.patient_share_cap_piasters,
      adminFeeBps: row.admin_fee_bps,
    });
    // Where the price came from: the provider's own price list, its parent hospital, or the general contract price
    const priceSource = row.unit_price_piasters
      ? effectivePrice(db, row.provider_id, row.service_id, row.contract_price_piasters).source
      : 'contract';
    const diagnosisItem = row.diagnosis_code ? getIcd10(db, row.diagnosis_code) : null;
    res.render('approvals/detail', {
      title: row.request_no, request: row, estimate, STATUS_LABEL, diagnosisItem,
      priceSource, PRICE_SOURCE_LABEL,
      brief: decisionBrief(db, rid),
      docs: docsFor(db, 'request', rid),
      docEntity: { type: 'request', id: rid, back: `/approvals/${rid}` },
      canUpload: true, canRequest: true, canReview: true,
    });
  });

  r.get('/:id/print', (req, res) => {
    const rid = id(req.params.id, { field: 'request' });
    const row = loadRequest(db, rid);
    if (!row) throw new HttpError(404, 'Request not found.');
    const estimate = computeClaim({
      invoicePiasters: row.estimated_amount_piasters,
      contractPricePiasters: row.contract_price_piasters,
      patientShareBps: row.patient_share_bps,
      patientShareCapPiasters: row.patient_share_cap_piasters,
      adminFeeBps: row.admin_fee_bps,
    });
    res.render('approvals/print', {
      title: row.request_no,
      request: row, estimate, STATUS_LABEL,
      diagnosisItem: row.diagnosis_code ? getIcd10(db, row.diagnosis_code) : null,
      printedAt: nowIso(),
    });
  });

  r.post('/:id/decide', requirePerm('requests', 'edit'), (req, res) => {
    const rid = id(req.params.id, { field: 'request' });
    const action = oneOf(req.body.action, Object.keys(DECISION), { field: 'decision' });
    const decision = DECISION[action];
    const reason = String(req.body.reason || '').trim();
    if ((action === 'reject' || action === 'request_documents') && reason.length < 3) {
      throw new HttpError(400, action === 'reject' ? 'A rejection reason is required.' : 'List the required documents.');
    }
    if (reason.length > 1000) throw new HttpError(400, 'The reason is too long.');

    const row = loadRequest(db, rid);
    if (!row) throw new HttpError(404, 'Request not found.');
    if (!['pending', 'documents_requested'].includes(row.status)) {
      throw new HttpError(409, msgFor(req)('Request {no} is already decided ({status}).', { no: row.request_no, status: STATUS_LABEL[row.status] }));
    }

    const result = tx(db, () => {
      const upd = q.run(db, `UPDATE approval_requests
          SET status = ?, decided_by = ?, decided_at = ?, decision_reason = ?, updated_at = ?
          WHERE id = ? AND status IN ('pending','documents_requested')`,
      decision.status, req.user.id, nowIso(), reason || null, nowIso(), rid);
      if (upd.changes === 0) throw new HttpError(409, 'The request was changed by someone else. Go back and refresh.');

      let claimNo = null;
      if (action === 'approve') {
        const placeholder = 'TMP-' + crypto.randomUUID();
        const ins = q.run(db, `INSERT INTO claims
            (claim_no, approval_request_id, member_id, provider_id, service_id, unit_price_piasters, status, created_at, updated_at)
            VALUES (?,?,?,?,?,?,'received',?,?)`,
        placeholder, rid, row.member_id, row.provider_id, row.service_id, row.contract_price_piasters, nowIso(), nowIso());
        claimNo = `CLM-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
        q.run(db, 'UPDATE claims SET claim_no = ? WHERE id = ?', claimNo, ins.lastId);
        audit(db, req.user.id, 'claim.created', 'claim', ins.lastId, { claim_no: claimNo, request_no: row.request_no });
        notifyRole(db, 'claims', {
          title: 'New claim from an approval',
          body: `Claim ${claimNo} arrived from request ${row.request_no} — ${row.service_name} / ${row.provider_name}.`,
          link: `/claims/${ins.lastId}`,
        });
        notifyProvider(db, row.provider_id, {
          title: `Request ${row.request_no} approved`,
          body: `${row.service_name} — approved, and claim ${claimNo} was created.`,
          link: '/portal/claims',
        });
      } else {
        notifyProvider(db, row.provider_id, {
          title: `Update on request ${row.request_no}`,
          body: action === 'reject' ? `The request was rejected: ${reason}` : `Additional documents required: ${reason}`,
          link: `/portal/requests/${rid}`,
        });
      }

      audit(db, req.user.id, `request.${decision.status}`, 'approval_request', rid, { action, reason });
      notify(db, row.member_id, {
        title: action === 'approve' ? `Your request ${row.request_no} was approved`
          : action === 'reject' ? `Your request ${row.request_no} was rejected` : `Documents required for request ${row.request_no}`,
        body: action === 'approve'
          ? `Service: ${row.service_name} — provider: ${row.provider_name}.${reason ? ' Notes: ' + reason : ''}`
          : reason,
        link: `/member/requests/${rid}`,
      });
      return { claimNo };
    });

    setFlash(db, req, action === 'approve'
      ? `Approved ${row.request_no}${result.claimNo ? ` and created claim ${result.claimNo}` : ''}.`
      : `Request ${row.request_no} updated (${decision.label}).`);
    res.redirect(303, `/approvals/${rid}`);
  });

  return r;
}
