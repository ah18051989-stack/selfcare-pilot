import express from 'express';
import { msgFor } from '../i18n/index.js';
import { q, tx } from '../db/index.js';
import { requireProvider, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { resolveDiagnosisCode } from '../db/icd10.js';
import { assertServiceAllowed } from '../lib/policies.js';
import { providerScope, priceListFor, effectivePrice, serviceAllowedForProvider, PROVIDER_TYPES, PRICE_SOURCE_LABEL } from '../lib/pricing.js';
import { id, text, HttpError } from '../lib/validate.js';
import { parseAmountToPiasters, computeClaim, formatEGP } from '../lib/money.js';
import { nowIso } from '../lib/dates.js';
import { notify, notifyRole, audit } from '../lib/notify.js';
import crypto from 'node:crypto';
import { docsFor } from './documents.js';
import { findApplicable, consumeAuth, activeAuthMatrix, authState, authStateLabel } from '../lib/preauth.js';
import { nextServiceCode } from '../lib/codes.js';
import { copayBpsForService } from '../lib/program-limits.js';

const STATUS_LABEL = {
  pending: 'Under review',
  approved: 'Approved',
  rejected: 'Rejected',
  documents_requested: 'Documents requested',
};

const CLAIM_LABEL = {
  received: 'Awaiting pricing',
  calculated: 'Calculated',
  partially_paid: 'Partially paid',
  paid: 'Fully paid',
  rejected: 'Rejected',
};

// Provider portal: a hospital sees its own cases and its affiliated doctors'; a doctor sees only its own

// ===== Members available to the provider =====
// مفيش تحميل كل المشتركين: البحث على السيرفر بالكود الوظيفي أو الاسم، بحد أقصى 50 نتيجة
// قاعدة أحمد: مفيش قائمة مشتركين مفتوحة، والمشترك بيظهر برقم الكارنية بالظبط بس
const searchMembersLimited = (db, term) => {
  const clean = String(term || '').trim().slice(0, 60);
  if (!clean) return [];
  return q.all(db, `SELECT id, full_name, employee_no FROM users
                    WHERE role = 'member' AND active = 1
                      AND LOWER(COALESCE(employee_no, '')) = ?
                    ORDER BY full_name LIMIT 5`, clean.toLowerCase());
};

// A doctor's members are those with a request, claim or appointment with them
const linkedMembers = (db, providerId) => q.all(db, `SELECT DISTINCT u.id, u.full_name, u.employee_no
  FROM users u
  WHERE u.role = 'member' AND u.active = 1 AND (
    EXISTS (SELECT 1 FROM approval_requests ar WHERE ar.member_id = u.id AND ar.provider_id = ?)
    OR EXISTS (SELECT 1 FROM claims c WHERE c.member_id = u.id AND c.provider_id = ?)
    OR EXISTS (SELECT 1 FROM appointments a WHERE a.member_id = u.id AND a.provider_id = ?)
  ) ORDER BY u.full_name LIMIT 200`, providerId, providerId, providerId);

// مقدم الخدمة بيدور بالمشترك (كود وظيفي أو اسم) والنتيجة محدودة — مفيش تحميل كامل
const membersForProvider = (db, provider, term) =>
  (provider.type === 'doctor' ? linkedMembers(db, provider.id) : searchMembersLimited(db, term));

const yearOf = () => String(new Date().getFullYear());

const usedThisYear = (db, memberId, serviceId) => Number(q.get(db, `SELECT COUNT(*) AS c FROM approval_requests
  WHERE member_id = ? AND service_id = ? AND status <> 'rejected' AND substr(created_at, 1, 4) = ?`,
memberId, serviceId, yearOf())?.c || 0);

const usageMatrix = (db, members) => {
  const matrix = {};
  for (const m of members) {
    const rows = q.all(db, `SELECT service_id, COUNT(*) AS c FROM approval_requests
      WHERE member_id = ? AND status <> 'rejected' AND substr(created_at, 1, 4) = ?
      GROUP BY service_id`, m.id, yearOf());
    matrix[m.id] = Object.fromEntries(rows.map((r) => [String(r.service_id), Number(r.c)]));
  }
  return matrix;
};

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
                              WHERE c.provider_id IN (${m}) AND c.batch_id IS NOT NULL
                              ORDER BY c.created_at DESC, c.id DESC LIMIT 6`, ...scope);
    const prices = priceListFor(db, provider.id);
    const auths = q.all(db, `SELECT pa.*, u.full_name AS member_name, u.employee_no,
                                    GROUP_CONCAT(s.name, ', ' ORDER BY s.name) AS service_names
                             FROM pre_authorizations pa
                             JOIN users u ON u.id = pa.member_id
                             LEFT JOIN pre_authorization_services ps ON ps.auth_id = pa.id
                             LEFT JOIN services s ON s.id = ps.service_id
                             WHERE pa.status = 'active' AND (pa.provider_id IN (${m}) OR pa.provider_id IS NULL)
                             GROUP BY pa.id, u.full_name, u.employee_no ORDER BY pa.valid_to ASC LIMIT 8`, ...scope);
    const appointments = q.all(db, `SELECT a.*, u.full_name AS member_name, s.name AS service_name
                                    FROM appointments a
                                    JOIN users u ON u.id = a.member_id
                                    LEFT JOIN services s ON s.id = a.service_id
                                    WHERE a.provider_id IN (${m})
                                    ORDER BY a.scheduled_at DESC LIMIT 10`, ...scope);
    res.render('portal/dashboard', {
      title: 'Provider portal',
      provider, parent, children, stats: stats || {}, requests, claims, prices, appointments,
      auths: auths.map((a) => ({ ...a, state: authState(a) })),
      STATUS_LABEL, CLAIM_LABEL, PROVIDER_TYPES, authStateLabel,
      ownPriceCount: prices.filter((p) => p.own).length,
    });
  });


  // ===== New approval request from the provider =====
  r.get('/requests/new', (req, res) => {
    const { provider } = context(req);
    const memberTerm = String(req.query.member_q || '').trim();
    const members = membersForProvider(db, provider, memberTerm);
    const prices = priceListFor(db, provider.id);
    res.render('portal/new-request', {
      title: 'New approval request',
      provider, members, memberTerm, prices,
      usage: usageMatrix(db, members),
      authMatrix: activeAuthMatrix(db, { memberIds: members.map((m) => m.id), providerId: provider.id }),
      restrictedToLinked: provider.type === 'doctor',
      form: {},
      error: null,
    });
  });

  // طلب موافقة بروشتة خارجية: المشترك اتعالج بره الشبكة وجاب الخدمات دي
  r.post('/requests', requirePerm('requests', 'create'), (req, res) => {
    const { provider } = context(req);
    const memberTerm = String(req.query.member_q || '').trim();
    const members = membersForProvider(db, provider, memberTerm);
    const prices = priceListFor(db, provider.id);
    const render = (error) => res.status(400).render('portal/new-request', {
      title: 'New approval request',
      provider, members, memberTerm, prices,
      usage: usageMatrix(db, members),
      authMatrix: activeAuthMatrix(db, { memberIds: members.map((m) => m.id), providerId: provider.id }),
      restrictedToLinked: provider.type === 'doctor',
      form: req.body,
      error,
    });

    let memberId; let serviceId; let amount; let diagnosis; let diagnosisCode;
    try {
      memberId = id(req.body.member_id, { field: 'member' });
      serviceId = id(req.body.service_id, { field: 'service' });
      diagnosis = text(req.body.diagnosis, { field: 'diagnosis', max: 900, min: 5 });
      diagnosisCode = resolveDiagnosisCode(db, req.body.diagnosis_code, { required: true });
      amount = parseAmountToPiasters(req.body.amount);
      if (!amount) throw new HttpError(400, 'The estimated cost is not valid (for example 1200 or 1200.50).');
      if (req.body.external) {
        const note = text(req.body.external_note, { field: 'external prescription note', max: 500, min: 5 });
        req.body.medical_recommendation = `${req.body.medical_recommendation || ''}\n[روشتة خارجية] ${note}`.trim();
      }
    } catch (err) {
      return render(err.message);
    }

    // التحقق من المشترك مباشرة بالمعرّف (مش من نتيجة البحث)، عشان الإنشاء ما يعتمدش على البحث
    const member = q.get(db, "SELECT id, full_name, employee_no, policy_id, program_id, active FROM users WHERE id = ? AND role = 'member'", memberId);
    if (!member) return render('Member not found.');
    if (provider.type === 'doctor') {
      const linked = q.get(db, `SELECT 1 AS ok FROM approval_requests WHERE member_id = ? AND provider_id = ?
        UNION SELECT 1 FROM claims WHERE member_id = ? AND provider_id = ?
        UNION SELECT 1 FROM appointments WHERE member_id = ? AND provider_id = ? LIMIT 1`,
      member.id, provider.id, member.id, provider.id, member.id, provider.id);
      if (!linked) {
        return render('This member is not one of yours. A doctor raises requests for members with a request or appointment with them.');
      }
    }

    const service = q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', serviceId);
    // مقدم الخدمة بيعمل الخدمات اللي في برايس ليسته هو بس، وخدمات الأسنان لمراكز الأسنان
    if (!service || !serviceAllowedForProvider(db, provider, service)) {
      throw new HttpError(409, 'الخدمة دي مش على قائمة أسعارك، فمش ممكن تطلبها.');
    }
    if (!service) return render('Service is not available.');
    // Policy gates for the member this request is raised for
    const memberRow = q.get(db, 'SELECT * FROM users WHERE id = ?', memberId);
    if (!memberRow) return render('Member not found.');
    // سريان الوثيقة والبرنامج: بنمنع بس لو الوثيقة منتهية/لسه ما بدأتش أو البرنامج مش فعّال
    if (memberRow.policy_id) {
      const policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', memberRow.policy_id);
      const today = new Date().toISOString().slice(0, 10);
      if (policy) {
        const start = String(policy.start_date || '').slice(0, 10);
        const end = String(policy.end_date || '').slice(0, 10);
        if (start && today < start) {
          return render(msgFor(req)('Policy {no} starts on {date}, so a request cannot be raised for this member yet.', { no: policy.policy_no, date: start }));
        }
        if (end && today > end) {
          return render(msgFor(req)('Policy {no} ended on {date}, so a request cannot be raised for this member.', { no: policy.policy_no, date: end }));
        }
      }
      if (memberRow.program_id) {
        const program = q.get(db, 'SELECT * FROM policy_programs WHERE id = ?', memberRow.program_id);
        if (!program || Number(program.active) !== 1) {
          return render(msgFor(req)('The member program is not active, so a request cannot be raised.'));
        }
      }
    }
    try {
      assertServiceAllowed(db, { service, member: memberRow });
    } catch (err) {
      return render(err.message);
    }

    const priceInfo = effectivePrice(db, provider.id, serviceId, service.contract_price_piasters);
    const estimate = computeClaim({
      invoicePiasters: amount,
      contractPricePiasters: priceInfo.price,
      patientShareBps: copayBpsForService(db, memberId, service),
      patientShareCapPiasters: service.patient_share_cap_piasters,
      adminFeeBps: service.admin_fee_bps,
    });

    const used = usedThisYear(db, memberId, serviceId);
    const limit = service.annual_limit_count ? Number(service.annual_limit_count) : null;
    const overLimit = limit !== null && used >= limit;
    // حد المرات منع مش تحذير: الطلب ميتعملش غير باستثناء معتمد من صاحب الوثيقة
    if (overLimit) {
      const exception = q.get(db, `SELECT id FROM policy_exceptions
        WHERE member_id = ? AND service_id = ? AND status = 'approved' AND amount_piasters > 0 LIMIT 1`, memberId, serviceId);
      if (!exception) {
        return render(msgFor(req)('This service has a limit of {limit} use(s) a year and the member has used {used}, so the request cannot be created. An approved policy exception is required.', { limit, used }));
      }
    }
    const preAuth = findApplicable(db, {
      memberId, serviceId, providerId: provider.id, amountPiasters: amount,
    });
    const autoApprove = !service.requires_preapproval || Boolean(preAuth);
    const notes = String(req.body.notes || '').trim().slice(0, 400);

    let recommendation = diagnosis;
    if (notes) recommendation += `\nProvider note: ${notes}`;
    if (overLimit) recommendation += `\n[System warning] The member has used ${used} of ${limit} uses allowed per year for this service.`;

    const created = tx(db, () => {
      const placeholder = 'TMP-' + crypto.randomUUID();
      const now = nowIso();
      const ins = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, diagnosis_code, estimated_amount_piasters,
         unit_price_piasters, patient_share_estimate_piasters, status, decided_by, decided_at, decision_reason,
         created_by, source, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      placeholder, memberId, serviceId, provider.id, recommendation, diagnosisCode, amount, priceInfo.price, estimate.patientShare,
      autoApprove ? 'approved' : 'pending',
      null,
      autoApprove ? now : null,
      preAuth ? `Active pre-approval no. ${preAuth.auth_no}.`
        : autoApprove ? 'Automatic approval — the service needs no pre-approval.' : null,
      req.user.id, 'provider', now, now);
      const no = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE approval_requests SET request_no = ?, service_code = ? WHERE id = ?', no, nextServiceCode(db), ins.lastId);
      if (preAuth) {
        q.run(db, 'UPDATE approval_requests SET pre_auth_id = ? WHERE id = ?', preAuth.id, ins.lastId);
        consumeAuth(db, preAuth, amount);
      }

      let claimNo = null;
      if (autoApprove) {
        const claimIns = q.run(db, `INSERT INTO claims
          (claim_no, approval_request_id, member_id, provider_id, service_id, unit_price_piasters, status, created_by, created_at, updated_at)
          VALUES (?,?,?,?,?,?, 'received', ?, ?, ?)`,
        'TMP-' + crypto.randomUUID(), ins.lastId, memberId, provider.id, serviceId, priceInfo.price, req.user.id, now, now);
        claimNo = `CLM-${new Date().getFullYear()}-${String(claimIns.lastId).padStart(4, '0')}`;
        q.run(db, 'UPDATE claims SET claim_no = ? WHERE id = ?', claimNo, claimIns.lastId);
        notifyRole(db, 'claims', {
          title: preAuth ? 'New claim from a pre-approval' : 'New claim from an automatic approval',
          body: `Claim ${claimNo} from request ${no} — ${service.name} / ${provider.name}.`,
          link: `/claims/${claimIns.lastId}`,
        });
      } else {
        notifyRole(db, 'approvals', {
          title: 'New approval request from a provider',
          body: `${provider.name} submitted request ${no} for member ${member.full_name} — ${service.name}.${overLimit ? ' (annual limit exceeded)' : ''}`,
          link: `/approvals/${ins.lastId}`,
        });
      }

      notify(db, memberId, {
        title: autoApprove ? `Request ${no} was approved` : `New approval request ${no}`,
        body: autoApprove
          ? preAuth
            ? `${provider.name} submitted a request for ${service.name} and it was approved under pre-approval ${preAuth.auth_no}. Your estimated share is ${formatEGP(estimate.patientShare)}.`
            : `${provider.name} submitted a request for ${service.name} and it was approved automatically (the service needs no pre-approval). Your estimated share is ${formatEGP(estimate.patientShare)}.`
          : `${provider.name} submitted a request for ${service.name}. Your estimated share is ${formatEGP(estimate.patientShare)}. The request is awaiting an Approvals decision.`,
        link: `/member/requests/${ins.lastId}`,
      });

      audit(db, req.user.id, 'request.created', 'approval_request', ins.lastId,
        { request_no: no, viaProvider: true, memberId, serviceId, overLimit, autoApprove,
          preAuth: preAuth ? preAuth.auth_no : null });
      return { id: ins.lastId, no, claimNo };
    });

    setFlash(db, req, created.claimNo
      ? `Request ${created.no} was recorded and approved${preAuth ? ` under pre-approval ${preAuth.auth_no}` : ' automatically'}, and claim ${created.claimNo} was created.`
      : `Request ${created.no} was recorded and sent to Approvals.`);
    res.redirect(303, `/portal/requests/${created.id}`);
  });

  r.get('/requests', (req, res) => {
    const { provider, scope } = context(req);
    const tab = ['open', 'decided', 'all'].includes(String(req.query.tab)) ? String(req.query.tab) : 'open';
    const where = tab === 'open' ? "ar.status IN ('pending','documents_requested')"
      : tab === 'decided' ? "ar.status IN ('approved','rejected')" : '1 = 1';
    // نطاق مقدم الخدمة: اللي تحت التنفيذ، والمنفذ اللي لسه متقفلش في مطالبة مجمعة
    const scopeWhere = "(ar.delivered_at IS NULL OR c.batch_id IS NULL)";
    const m = marks(scope);
    // قاعدة أحمد: مفيش موافقات بتظهر افتراضيًا — لازم بحث برقم الكارنية بالظبط
    const card = String(req.query.q || '').trim().slice(0, 60);
    const member = card
      ? q.get(db, "SELECT id, full_name, employee_no FROM users WHERE role = 'member' AND LOWER(COALESCE(employee_no, '')) = ? LIMIT 1", card.toLowerCase())
      : null;
    const rows = !card || !member ? [] : q.all(db, `SELECT ar.*, ar.service_code AS svc_code, s.name AS service_name, s.code AS service_code,
                                   m.full_name AS member_name, m.employee_no, p.name AS provider_name,
                                   c.claim_no
                            FROM approval_requests ar
                            JOIN services s ON s.id = ar.service_id
                            JOIN users m ON m.id = ar.member_id
                            JOIN providers p ON p.id = ar.provider_id
                            LEFT JOIN claims c ON c.approval_request_id = ar.id
                            WHERE ar.provider_id IN (${m}) AND ${where} AND ${scopeWhere} AND ar.member_id = ?
                            ORDER BY CASE WHEN ar.status IN ('pending','documents_requested') THEN 0 ELSE 1 END,
                                     ar.created_at DESC, ar.id DESC
                            LIMIT 200`, ...scope, member.id);
    const counts = q.get(db, `SELECT
        SUM(CASE WHEN status IN ('pending','documents_requested') THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
        FROM approval_requests WHERE provider_id IN (${m})`, ...scope);
    res.render('portal/requests', {
      title: 'Approval requests', provider, rows, tab, card, member, searched: Boolean(card),
      counts: counts || {}, STATUS_LABEL,
      tabLinks: { requests: '/portal/requests', preauth: '/preauth' }, activeTab: 'requests',
    });
  });

  r.get('/requests/:id', (req, res) => {
    const { provider, scope } = context(req);
    const rid = id(req.params.id, { field: 'request' });
    const m = marks(scope);
    const row = q.get(db, `SELECT ar.*, ar.service_code AS svc_code, s.name AS service_name, s.code AS service_code,
                                  COALESCE(ar.unit_price_piasters, s.contract_price_piasters) AS contract_price_piasters,
                                  s.patient_share_bps, s.patient_share_cap_piasters,
                                  m.full_name AS member_name, m.employee_no, p.name AS provider_name,
                                  c.claim_no, c.status AS claim_status,
                                  v.visit_no, v.visit_date
                           FROM approval_requests ar
                           JOIN services s ON s.id = ar.service_id
                           JOIN users m ON m.id = ar.member_id
                           JOIN providers p ON p.id = ar.provider_id
                           LEFT JOIN claims c ON c.approval_request_id = ar.id
                           LEFT JOIN visits v ON v.id = ar.visit_id
                           WHERE ar.id = ? AND ar.provider_id IN (${m})`, rid, ...scope);
    if (!row) throw new HttpError(404, 'Request not found, or it does not belong to this provider.');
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
    // مقدم الخدمة بيشوف مطالباته اللي في باتش مجمع بس
    const rows = q.all(db, `SELECT c.*, s.name AS service_name, s.name_ar AS service_name_ar, m.full_name AS member_name, p.name AS provider_name,
                                   ar.request_no
                            FROM claims c
                            JOIN services s ON s.id = c.service_id
                            JOIN users m ON m.id = c.member_id
                            JOIN providers p ON p.id = c.provider_id
                            JOIN approval_requests ar ON ar.id = c.approval_request_id
                            WHERE c.provider_id IN (${m}) AND c.batch_id IS NOT NULL AND ${where}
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
      title: 'My claims', provider, rows, tab, totals: totals || {}, CLAIM_LABEL,
    });
  });

  r.get('/claims/:id', (req, res) => {
    const { provider, scope } = context(req);
    const cid = id(req.params.id, { field: 'claim' });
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
    if (!claim) throw new HttpError(404, 'Claim not found, or it does not belong to this provider.');
    const payments = q.all(db, `SELECT pm.* FROM payments pm WHERE pm.claim_id = ? ORDER BY pm.created_at DESC, pm.id DESC`, cid);
    const remaining = Math.max(0, Number(claim.net_payable_piasters) - Number(claim.paid_piasters));
    res.render('portal/claim-detail', {
      title: claim.claim_no, provider, claim, payments, remaining, CLAIM_LABEL,
      METHODS: { bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash' },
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
      title: 'Payments', provider, batches, payments, totals: totals || {},
      METHODS: { bank_transfer: 'Bank transfer', cheque: 'Cheque', cash: 'Cash' },
    });
  });

  r.get('/prices', (req, res) => {
    const { provider, parent, children } = context(req);
    // مقدم الخدمة بيشوف أسعاره هو بس — مفيش أسعار مقدم خدمة تاني ولا كتالوج الشبكة
    const rows = priceListFor(db, provider.id).filter((p) => p.own);
    const inherited = [];
    res.render('portal/prices', {
      title: 'Price list', provider, parent, children, rows, inherited,
      PRICE_SOURCE_LABEL, PROVIDER_TYPES,
    });
  });

  return r;
}
