import crypto from 'node:crypto';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireRole, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { assertServiceAllowed, createExceptionRequest, notifyPolicyOwner, genderBlocked } from '../lib/policies.js';
import { notifyRole, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, computeClaim, formatEGP } from '../lib/money.js';
import { effectivePrice, priceMatrix, providerLabel } from '../lib/pricing.js';
import { docsFor } from './documents.js';
import { findApplicable, consumeAuth, createClaimForRequest, authState, authStateLabel } from '../lib/preauth.js';
import { text, id, HttpError } from '../lib/validate.js';
import { msgFor } from '../i18n/index.js';
import { nextServiceCode } from '../lib/codes.js';
import { chargeEstimate } from '../lib/ledger.js';
import { coverageByService } from '../lib/coverage-usage.js';
import { memberProgramLimits } from '../lib/program-limits.js';
import { checkEligibility } from '../lib/eligibility.js';
import { copayBpsForService } from '../lib/program-limits.js';
import { tierBlockedReason } from '../lib/provider-tiers.js';

const STATUS_LABEL = {
  pending: 'Under review',
  approved: 'Approved',
  rejected: 'Rejected',
  documents_requested: 'Documents requested',
};


// حدود التغطية للمشترك: تغطية الخدمة من الوثيقة، الحد السنوي، والمستخدم منه
function limitsForMember(db, user, policy) {
  const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
  const coverages = policy ? q.all(db, 'SELECT * FROM policy_coverages WHERE policy_id = ?', policy.id) : [];
  const byService = new Map();
  const byCategory = new Map();
  for (const c of coverages) {
    if (c.scope === 'service' && c.service_id) byService.set(Number(c.service_id), c);
    else if (c.scope === 'category' && c.category) byCategory.set(String(c.category), c);
  }
  const usage = coverageByService(db, { memberId: user.id });
  return services.map((s) => {
    const rule = byService.get(Number(s.id)) || byCategory.get(String(s.category)) || null;
    return {
      code: s.code,
      name: s.name,
      category: s.category,
      covered: rule ? rule.coverage === 'covered' : true,
      note: rule ? rule.note : null,
      annual_limit: s.annual_limit_count === null || s.annual_limit_count === undefined ? null : Number(s.annual_limit_count),
      used: (usage.get(Number(s.id)) || {}).claims || 0,
      consumed: (usage.get(Number(s.id)) || {}).consumed || 0,
      patient_share_bps: Number(s.patient_share_bps || 0),
    };
  });
}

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
    const auths = q.all(db, `SELECT pa.*, p.name AS provider_name, GROUP_CONCAT(s.name, ', ' ORDER BY s.name) AS service_names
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
      title: 'My requests',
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
                                                 GROUP_CONCAT(s.name, ', ' ORDER BY s.name) AS service_names
                                          FROM pre_authorizations pa
                                          LEFT JOIN providers p ON p.id = pa.provider_id
                                          LEFT JOIN pre_authorization_services ps ON ps.auth_id = pa.id
                                          LEFT JOIN services s ON s.id = ps.service_id
                                          WHERE pa.member_id = ? AND pa.status = 'active'
                                          GROUP BY pa.id, p.name ORDER BY pa.valid_to ASC`, memberId)
    .map((a) => ({ ...a, state: authState(a) }))
    .filter((a) => a.state === 'active');

  const formData = (member) => {
    // خدمات السيدات مابتظهرش خالص للعضو الرجل
    const services = q.all(db, `SELECT * FROM services WHERE active = 1
      AND (gender_restriction = 'any' OR ? = 'female') ORDER BY category, name`, String((member && member.gender) || ''));
    const providers = q.all(db, `SELECT p.*, sp.name AS specialty_name FROM providers p LEFT JOIN specialties sp ON sp.id = p.specialty_id WHERE p.active = 1 ORDER BY
        CASE p.type WHEN 'hospital' THEN 0 WHEN 'clinic' THEN 1 WHEN 'scan' THEN 2 WHEN 'lab' THEN 3 WHEN 'pharmacy' THEN 4 ELSE 5 END, p.name
        LIMIT 200`);
    return { services, providers, matrix: priceMatrix(db), label: providerLabel };
  };

  // Request list: the same path the form posts to (used to 404 when opened with GET)
  // ===== Service confirmation from the member's side =====
  // The provider delivers, and the member confirms receipt from their own portal.
  r.get('/services', (req, res) => {
    const rows = q.all(db, `
      SELECT ar.*, s.name AS service_name, s.code AS service_code, p.name AS provider_name, p.type AS provider_type,
             v.visit_no
      FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      JOIN providers p ON p.id = ar.provider_id
      LEFT JOIN visits v ON v.id = ar.visit_id
      WHERE ar.member_id = ? AND (
        ar.delivered_at IS NOT NULL
        OR ar.received_at IS NOT NULL
        OR (ar.status = 'approved' AND s.category = 'Outpatient clinics')
      )
      ORDER BY (ar.member_confirmed_at IS NOT NULL), ar.delivered_at DESC, ar.id DESC`, req.user.id);
    res.render('member/services', {
      title: 'Service confirmation',
      awaiting: rows.filter((r) => !r.member_confirmed_at),
      confirmed: rows.filter((r) => r.member_confirmed_at),
    });
  });

  r.post('/services/:id/confirm', (req, res) => {
    const row = q.get(db, `SELECT ar.*, s.name AS service_name, s.category FROM approval_requests ar
      JOIN services s ON s.id = ar.service_id
      WHERE ar.id = ? AND ar.member_id = ?`, id(req.params.id, { field: 'service' }), req.user.id);
    if (!row) throw new HttpError(404, 'Service not found.');
    const exam = row.category === 'Outpatient clinics';
    // المشترك بيأكد استلام الخدمة بعد ما مقدم الخدمة يحجزها (أو يسلمها)، والتأكيد ده شرط لقفلها عنده
    if (!row.received_at && !row.delivered_at && !(exam && row.status === 'approved')) {
      throw new HttpError(400, 'The provider has not taken this service yet.');
    }
    if (row.member_confirmed_at) {
      setFlash(db, req, msgFor(req)('You already confirmed this service.'), 'warn');
      return res.redirect(303, '/member/services');
    }
    const stamp = nowIso();
    q.run(db, 'UPDATE approval_requests SET member_confirmed_at = ?, member_confirmed_by = ?, updated_at = ? WHERE id = ?',
      stamp, req.user.id, stamp, row.id);
    audit(db, req.user.id, 'service.member_confirmed', 'approval_request', row.id, { provider_id: row.provider_id });
    setFlash(db, req, msgFor(req)('You confirmed receiving {service}.', { service: row.service_name }));
    res.redirect(303, '/member/services');
  });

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
    res.render('member/requests', { title: 'My requests', stats: stats || {}, requests, STATUS_LABEL });
  });

  r.get('/requests/new', (req, res) => {
    const data = formData(req.user);
    res.render('member/new-request', {
      title: 'New approval request',
      ...data,
      preAuths: myAuths(req.user.id),
      error: null,
      form: {},
    });
  });

  r.post('/requests', requirePerm('requests', 'create'), (req, res) => {
    const render = (error) => res.status(400).render('member/new-request', {
      title: 'New approval request',
      ...formData(req.user),
      preAuths: myAuths(req.user.id),
      error,
      form: req.body,
    });

    let serviceId; let providerId; let recommendation; let estimated;
    try {
      serviceId = id(req.body.service_id, { field: 'service' });
      providerId = id(req.body.provider_id, { field: 'provider' });
      recommendation = text(req.body.medical_recommendation, { field: 'medical recommendation', max: 1000, min: 5 });
      // السعر التقديري اختياري: بيستخدم للخدمات اللي مالها سعر تعاقد بس
      estimated = req.body.estimated_amount ? parseAmountToPiasters(req.body.estimated_amount) : null;
    } catch (err) {
      return render(err.message);
    }

    const service = q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', serviceId);
    if (!service) return render('Service is not available.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ? AND active = 1', providerId);
    if (!provider) return render('Provider is not available.');

    // الأهلية: فترة انتظار الوثيقة، وحدود البرنامج (الحد الأقصى والحد الفرعي للفئة)
    const eligible = checkEligibility(db, { user: req.user, service });
    if (!eligible.ok) return render(eligible.reason);

    // خدمة مخصصة للسيدات وقدمها عضو رجل: الطلب بيتسجل مرفوض أوتوماتيك بسبب واضح، ومابيدخلش طابور الموافقات
    if (genderBlocked(service, req.user)) {
      const now = nowIso();
      const reason = `${service.name} خدمة مخصصة للسيدات فقط — الطلب اترفض أوتوماتيك ومش محتاج مراجعة.`;
      const svcCode = nextServiceCode(db);
      const ins = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, status, decided_at, decision_reason,
         created_by, source, service_code, estimated_amount_piasters, unit_price_piasters,
         patient_share_estimate_piasters, created_at, updated_at)
        VALUES (?,?,?,?,?,'rejected',?,?,?,?,?,0,0,0,?,?)`,
      'TMP-' + crypto.randomUUID(), req.user.id, serviceId, providerId, recommendation, now, reason, req.user.id, 'member', svcCode, now, now);
      const no = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE approval_requests SET request_no = ? WHERE id = ?', no, ins.lastId);
      setFlash(db, req, reason, 'warn');
      res.redirect(303, '/member/requests');
      return;
    }

    // مقدم الخدمة بره سقف فئة برنامج المشترك: الطلب بيترفض أوتوماتيك، ومابيدخلش طابور الموافقات
    const tierReason = tierBlockedReason(db, req.user, provider);
    if (tierReason) {
      const now = nowIso();
      const svcCode = nextServiceCode(db);
      const ins = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, status, decided_at, decision_reason,
         created_by, source, service_code, estimated_amount_piasters, unit_price_piasters,
         patient_share_estimate_piasters, created_at, updated_at)
        VALUES (?,?,?,?,?,'rejected',?,?,?,?,?,0,0,0,?,?)`,
      'TMP-' + crypto.randomUUID(), req.user.id, serviceId, providerId, recommendation, now, tierReason, req.user.id, 'member', svcCode, now, now);
      const no = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE approval_requests SET request_no = ? WHERE id = ?', no, ins.lastId);
      setFlash(db, req, tierReason, 'warn');
      res.redirect(303, '/member/requests');
      return;
    }

    // Policy gates: a valid policy and the right member for the service. A service outside the
    // contract does not stop here — the request waits for a one-off exception from the policy owner.
    let policyCheck;
    try {
      policyCheck = assertServiceAllowed(db, { service, member: req.user });
    } catch (err) {
      return render(err.message);
    }

    // Effective price: the provider price list (or its parent hospital), otherwise the contract price
    const priceInfo = effectivePrice(db, providerId, serviceId, service.contract_price_piasters);
    // التسعير إجباري من سعر التعاقد: السعر التقديري للخدمات اللي مالها سعر تعاقد بس
    const contractPriced = Number(priceInfo.price) > 0;
    if (!contractPriced && !estimated) {
      return render('The estimated amount is required for a service with no contract price.');
    }
    const chargeBase = contractPriced ? Number(priceInfo.price) : estimated;
    const estimate = computeClaim({
      invoicePiasters: chargeBase,
      contractPricePiasters: priceInfo.price,
      patientShareBps: copayBpsForService(db, req.user.id, service),
      patientShareCapPiasters: service.patient_share_cap_piasters,
      adminFeeBps: service.admin_fee_bps,
    });

    // Is there an active pre-approval covering this service? If so the request is approved instantly and deducted from it
    const preAuth = findApplicable(db, {
      memberId: req.user.id, serviceId, providerId, amountPiasters: chargeBase,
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
      chargeBase, priceInfo.price, estimate.patientShare,
      preAuth ? 'approved' : 'pending',
      preAuth ? now : null,
      preAuth ? `Active pre-approval no. ${preAuth.auth_no}.`
        : policyCheck.needsException ? `Not covered by policy ${policyCheck.policy.policy_no} — waiting for a policy exception.` : null,
      preAuth ? preAuth.id : null,
      req.user.id, now, now);
      // السعر التقديري بيتحجز من رصيد المشترك لحد ما الخدمة تتقفل بالسعر النهائي
      chargeEstimate(db, {
        memberId: req.user.id, approvalRequestId: ins.lastId, amountPiasters: estimate.patientShare,
        note: `estimate for ${service.code}`,
      });
      const no = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE approval_requests SET request_no = ?, service_code = ? WHERE id = ?', no, nextServiceCode(db), ins.lastId);
      audit(db, req.user.id, 'request.created', 'approval_request', ins.lastId,
        { request_no: no, estimated, unitPrice: priceInfo.price, preAuth: preAuth ? preAuth.auth_no : null });

      let exceptionId = null;
      if (policyCheck.needsException) {
        const ex = createExceptionRequest(db, {
          policyId: policyCheck.policy.id, memberId: req.user.id, serviceId,
          requestId: ins.lastId, amountPiasters: estimated,
          reason: `Exception requested for request ${no} (${service.name}).`,
        });
        exceptionId = ex.id;
        q.run(db, 'UPDATE approval_requests SET policy_exception_id = ? WHERE id = ?', exceptionId, ins.lastId);
        notifyPolicyOwner(db, policyCheck.policy.id, {
          title: 'Exception request waiting for you',
          body: `${req.user.full_name} needs ${service.name} (${formatEGP(estimated)}), which is not covered by ${policyCheck.policy.policy_no}.`,
          link: '/policy/exceptions',
        });
      }

      let claimNo = null;
      if (preAuth) {
        consumeAuth(db, preAuth, estimated);
        const claim = createClaimForRequest(db, {
          requestId: ins.lastId, memberId: req.user.id, providerId, serviceId, unitPrice: priceInfo.price,
          userId: req.user.id,
        });
        claimNo = claim.claimNo;
        notifyRole(db, 'claims', {
          title: 'New claim from a pre-approval',
          body: `Claim ${claimNo} from request ${no} — ${service.name} / ${provider.name}.`,
          link: `/claims/${claim.id}`,
        });
      } else {
        notifyRole(db, 'approvals', {
          title: 'New approval request',
          body: `${req.user.full_name} submitted request ${no} — ${service.name} at ${provider.name}.`,
          link: `/approvals/${ins.lastId}`,
        });
      }
      notifyProvider(db, providerId, {
        title: preAuth ? `Request approved under pre-approval ${no}` : 'New approval request for the provider',
        body: preAuth
          ? `Request ${no} — ${service.name} for member ${req.user.full_name} approved under pre-approval ${preAuth.auth_no}.`
          : `Request ${no} — ${service.name} for member ${req.user.full_name}. Awaiting an Approvals decision.`,
        link: `/portal/requests/${ins.lastId}`,
      });
      return { id: ins.lastId, no, claimNo };
    });

    setFlash(db, req, created.claimNo
      ? `Request ${created.no} was recorded under the pre-approval and claim ${created.claimNo} was created.`
      : `Request ${created.no} was sent for review.`);
    res.redirect(303, `/member/requests/${created.id}`);
  });

  r.get('/requests/:id', (req, res) => {
    const rid = id(req.params.id, { field: 'request' });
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
    if (!row) throw new HttpError(404, 'Request not found.');
    res.render('member/request-detail', {
      title: row.request_no, request: row, STATUS_LABEL,
      docs: docsFor(db, 'request', rid),
      docEntity: { type: 'request', id: rid, back: `/member/requests/${rid}` },
      canUpload: true, canRequest: false, canReview: false,
    });
  });

  // ===== تفاصيل الدفع مش على منصة المشترك =====
  // المشترك بيشوف الموافقات اللي طلعت عليه بس؛ المبالغ ونصيبه في منصة صاحب الوثيقة.
  r.get('/claims', (req, res) => {
    setFlash(db, req, msgFor(req)('member_portal.payment_details_not_here'), 'error');
    res.redirect('/member');
  });

  // ===== حدود التغطية: بتظهر للمشترك بس لو صاحب الوثيقة منحه الصلاحية =====
  r.get('/limits', (req, res) => {
    if (!Number(req.user.show_coverage_limits)) {
      throw new HttpError(403, msgFor(req)('member_portal.limits_not_allowed'));
    }
    const policy = req.user.policy_id ? q.get(db, 'SELECT * FROM policies WHERE id = ?', req.user.policy_id) : null;
    const rows = limitsForMember(db, req.user, policy);
    // حدود البرنامج العلاجي للمشترك: الحد الأقصى والحدود الفرعية والتحمّلات
    const program = memberProgramLimits(db, req.user, policy);
    res.render('member/limits', { title: 'Coverage limits', policy, rows, program, formatEGP });
  });

  return r;
}
