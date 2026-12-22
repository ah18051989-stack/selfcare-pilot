import { msgFor } from '../i18n/index.js';
import crypto from 'node:crypto';
import express from 'express';
import { q, tx } from '../db/index.js';
import { bumpApprovalStats } from '../lib/balances.js';
import { requireAuth, requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { getIcd10 } from '../db/icd10.js';
import { notify, notifyRole, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { computeClaim } from '../lib/money.js';
import { copayForClaim, adminFeeForClaim } from '../lib/claim-inputs.js';
import { entityEvents, lifecycleDates } from '../lib/timeline.js';
import { copayBpsForService } from '../lib/program-limits.js';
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
    const copayBps = copayForClaim(db, row.member_id, row.category);
    const fee = adminFeeForClaim(db, row.provider_id, row.admin_fee_bps);
    const estimate = computeClaim({
      invoicePiasters: row.estimated_amount_piasters,
      contractPricePiasters: row.contract_price_piasters,
      patientShareBps: copayBps,
      patientShareCapPiasters: row.patient_share_cap_piasters,
      adminFeeBps: fee.bps,
      adminFeeBase: fee.base,
    });
    // Where the price came from: the provider's own price list, its parent hospital, or the general contract price
    const priceSource = row.unit_price_piasters
      ? effectivePrice(db, row.provider_id, row.service_id, row.contract_price_piasters).source
      : 'contract';
    const diagnosisItem = row.diagnosis_code ? getIcd10(db, row.diagnosis_code) : null;
    res.render('approvals/detail', {
      title: row.request_no, request: row, estimate, copayBps, adminFeeBps: fee.bps, STATUS_LABEL, diagnosisItem,
      dates: lifecycleDates(db, 'request', row), events: entityEvents(db, 'approval_request', rid),
      priceSource, PRICE_SOURCE_LABEL,
      brief: decisionBrief(db, rid),
      exceptions: q.all(db, `SELECT e.*, u.full_name AS decided_by_name FROM policy_exceptions e
                             LEFT JOIN users u ON u.id = e.decided_by WHERE e.request_id = ? ORDER BY e.id DESC`, rid),
      docs: docsFor(db, 'request', rid),
      docEntity: { type: 'request', id: rid, back: `/approvals/${rid}` },
      canUpload: true, canRequest: true, canReview: true,
    });
  });

  r.get('/:id/print', (req, res) => {
    const rid = id(req.params.id, { field: 'request' });
    const row = loadRequest(db, rid);
    if (!row) throw new HttpError(404, 'Request not found.');
    const copayBps = copayForClaim(db, row.member_id, row.category);
    const fee = adminFeeForClaim(db, row.provider_id, row.admin_fee_bps);
    const estimate = computeClaim({
      invoicePiasters: row.estimated_amount_piasters,
      contractPricePiasters: row.contract_price_piasters,
      patientShareBps: copayBps,
      patientShareCapPiasters: row.patient_share_cap_piasters,
      adminFeeBps: fee.bps,
      adminFeeBase: fee.base,
    });
    res.render('approvals/print', {
      title: row.request_no,
      request: row, estimate, copayBps, adminFeeBps: fee.bps, STATUS_LABEL,
      diagnosisItem: row.diagnosis_code ? getIcd10(db, row.diagnosis_code) : null,
      printedAt: nowIso(),
    });
  });

  // ===== طلب استثناء من شاشة القرار: بيروح لصاحب الوثيقة، والفلوس من وعاء الوثيقة بس =====
  r.post('/:id/exception', requirePerm('requests', 'edit'), (req, res) => {
    const rid = id(req.params.id, { field: 'request' });
    const row = loadRequest(db, rid);
    if (!row) throw new HttpError(404, 'Request not found.');
    const member = q.get(db, 'SELECT id, full_name, policy_id FROM users WHERE id = ?', row.member_id);
    if (!member || !member.policy_id) throw new HttpError(409, 'The member is not attached to a policy, so there is no pool to draw from.');
    const policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', member.policy_id);
    const reason = String(req.body.reason || '').trim().slice(0, 400);
    if (reason.length < 5) throw new HttpError(400, 'اكتب سبب الاستثناء.');
    const amount = parseAmountToPiasters(req.body.amount) || Number(row.estimated_amount_piasters || 0);
    if (!amount || amount <= 0) throw new HttpError(400, 'مبلغ الاستثناء غير صحيح.');
    const existing = q.get(db, "SELECT * FROM policy_exceptions WHERE request_id = ? AND status = 'pending'", rid);
    if (existing) throw new HttpError(409, 'فيه طلب استثناء مفتوح على الطلب ده بالفعل.');
    const ins = q.run(db, `INSERT INTO policy_exceptions (policy_id, member_id, service_id, request_id, amount_piasters, status, reason, created_at)
                           VALUES (?,?,?,?,?, 'pending', ?, ?)`,
    policy.id, member.id, row.service_id, rid, amount, reason, nowIso());
    audit(db, req.user.id, 'exception.requested', 'policy_exception', ins.lastId, { request_no: row.request_no, amount });
    // الطلب بيروح لصاحب الوثيقة
    const owners = q.all(db, "SELECT id FROM users WHERE role = 'policy_owner' AND policy_id = ? AND active = 1", policy.id);
    for (const owner of owners) {
      notify(db, owner.id, {
        title: `طلب استثناء على الوثيقة ${policy.policy_no}`,
        body: `${member.full_name} — ${row.service_name} بمبلغ ${(amount / 100).toFixed(2)} EGP. السبب: ${reason}`,
        link: '/policy/exceptions',
      });
    }
    setFlash(db, req, `طلب الاستثناء اتحول لصاحب الوثيقة ${policy.policy_no}.`);
    res.redirect(303, `/approvals/${rid}`);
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
      // عدّاد القرارات بيتحدّث في نفس معاملة القرار
      if (decision.status === 'approved' || decision.status === 'rejected') {
        const createdMs = row.created_at ? new Date(row.created_at).getTime() : NaN;
        const hours = Number.isFinite(createdMs) ? Math.max(0, (Date.now() - createdMs) / 3600000) : 0;
        bumpApprovalStats(db, hours, decision.status);
      }

      let claimNo = null;
      if (action === 'approve') {
        const placeholder = 'TMP-' + crypto.randomUUID();
        const ins = q.run(db, `INSERT INTO claims
            (claim_no, approval_request_id, member_id, provider_id, service_id, unit_price_piasters, status, created_by, created_at, updated_at)
            VALUES (?,?,?,?,?,?,'received',?,?,?)`,
        placeholder, rid, row.member_id, row.provider_id, row.service_id, row.contract_price_piasters, req.user.id, nowIso(), nowIso());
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
