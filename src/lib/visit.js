import { q } from '../db/index.js';
import { nowIso } from './dates.js';
import { effectivePrice } from './pricing.js';
import { computeClaim, formatEGP } from './money.js';
import { findApplicable, consumeAuth, createClaimForRequest } from './preauth.js';
import { notify, notifyRole, notifyProvider, audit } from './notify.js';
import { nextVisitNo, nextServiceCode } from './codes.js';

export const VISIT_STATUS = { open: 'مفتوح', closed: 'مقفول' };

export const REQUEST_STATUS = {
  pending: 'قيد المراجعة',
  approved: 'تمت الموافقة',
  rejected: 'مرفوض',
  documents_requested: 'مطلوب مستندات',
};

// ===== إنشاء كشف =====
export function createVisit(db, {
  memberId, providerId, doctorId = null, visitDate, complaint = null,
  diagnosis = null, plan = null, notes = null, userId,
}) {
  const now = nowIso();
  const visitNo = nextVisitNo(db);
  const ins = q.run(db, `INSERT INTO visits
    (visit_no, member_id, provider_id, doctor_id, visit_date, complaint, diagnosis, plan, notes, status, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?, 'open', ?, ?, ?)`,
  visitNo, memberId, providerId, doctorId, visitDate, complaint, diagnosis, plan, notes, userId, now, now);
  audit(db, userId, 'visit.created', 'visit', ins.lastId, { visit_no: visitNo, memberId, providerId });
  return { id: ins.lastId, visitNo };
}

// ===== إضافة خدمة على الكشف =====
// كل خدمة بتاخد كود خدمة، وبتتحسب بسعر قائمة مقدم الخدمة، وبتستخدم الموافقة المسبقة لو موجودة.
export function addServiceToVisit(db, {
  visit, service, providerId, userId, note = null, source = 'visit',
}) {
  const price = effectivePrice(db, providerId, service.id, service.contract_price_piasters);
  const estimate = computeClaim({
    invoicePiasters: price.price,
    contractPricePiasters: price.price,
    patientShareBps: service.patient_share_bps,
    patientShareCapPiasters: service.patient_share_cap_piasters,
    adminFeeBps: service.admin_fee_bps,
  });
  const preAuth = findApplicable(db, {
    memberId: visit.member_id, serviceId: service.id, providerId, amountPiasters: price.price,
  });
  const autoApprove = !service.requires_preapproval || Boolean(preAuth);
  const now = nowIso();
  const serviceCode = nextServiceCode(db);
  const recommendation = [
    visit.diagnosis ? `التشخيص: ${visit.diagnosis}` : null,
    visit.plan ? `خطة العلاج: ${visit.plan}` : null,
    note,
  ].filter(Boolean).join('\n') || 'خدمة مطلوبة ضمن الكشف الإلكتروني.';

  const ins = q.run(db, `INSERT INTO approval_requests
    (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
     unit_price_piasters, patient_share_estimate_piasters, status, decided_at, decision_reason,
     created_by, source, visit_id, service_code, pre_auth_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  'TMP-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8),
  visit.member_id, service.id, providerId, recommendation, price.price, price.price, estimate.patientShare,
  autoApprove ? 'approved' : 'pending',
  autoApprove ? now : null,
  preAuth ? `موافقة مسبقة سارية رقم ${preAuth.auth_no}.`
    : autoApprove ? 'موافقة تلقائية — الخدمة مش محتاجة موافقة مسبقة.' : null,
  userId, source, visit.id, serviceCode, preAuth ? preAuth.id : null, now, now);

  const requestNo = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
  q.run(db, 'UPDATE approval_requests SET request_no = ? WHERE id = ?', requestNo, ins.lastId);

  let claimNo = null;
  if (autoApprove) {
    if (preAuth) consumeAuth(db, preAuth, price.price);
    const claim = createClaimForRequest(db, {
      requestId: ins.lastId, memberId: visit.member_id, providerId, serviceId: service.id, unitPrice: price.price,
    });
    claimNo = claim.claimNo;
  }

  const member = q.get(db, 'SELECT * FROM users WHERE id = ?', visit.member_id);
  notify(db, visit.member_id, {
    title: `خدمة جديدة على كشفك ${visit.visit_no}`,
    body: `${service.name} — كود الخدمة ${serviceCode}.${autoApprove ? ' تمت الموافقة عليها.' : ' بانتظار قرار الموافقات.'}`,
    link: `/visits/${visit.id}`,
  });
  if (!autoApprove) {
    notifyRole(db, 'approvals', {
      title: 'خدمة جديدة ضمن كشف إلكتروني',
      body: `${service.name} للمشترك ${member ? member.full_name : ''} — الكشف ${visit.visit_no} / الخدمة ${serviceCode}.`,
      link: `/approvals/${ins.lastId}`,
    });
  }
  audit(db, userId, 'visit.service_added', 'approval_request', ins.lastId,
    { visit_no: visit.visit_no, service_code: serviceCode, service: service.code, autoApprove, claimNo });

  return {
    requestId: ins.lastId, requestNo, serviceCode, claimNo, autoApprove,
    price: price.price, patientShare: estimate.patientShare,
  };
}

// ===== خدمات الكشف =====
export const visitServices = (db, visitId) => q.all(db, `
  SELECT ar.*, s.name AS service_name, s.code AS service_code_ref, s.category,
         p.name AS provider_name,
         c.id AS claim_id, c.claim_no, c.status AS claim_status, c.invoice_no,
         cb.batch_no
  FROM approval_requests ar
  JOIN services s ON s.id = ar.service_id
  JOIN providers p ON p.id = ar.provider_id
  LEFT JOIN claims c ON c.approval_request_id = ar.id
  LEFT JOIN claim_batches cb ON cb.id = c.batch_id
  WHERE ar.visit_id = ?
  ORDER BY ar.id ASC`, visitId);

export const loadVisit = (db, visitId) => q.get(db, `
  SELECT v.*, m.full_name AS member_name, m.employee_no, m.email AS member_email,
         p.name AS provider_name, p.type AS provider_type,
         d.full_name AS doctor_name, cu.full_name AS created_by_name,
         (SELECT COUNT(*) FROM approval_requests ar WHERE ar.visit_id = v.id) AS services_count
  FROM visits v
  JOIN users m ON m.id = v.member_id
  JOIN providers p ON p.id = v.provider_id
  LEFT JOIN users d ON d.id = v.doctor_id
  LEFT JOIN users cu ON cu.id = v.created_by
  WHERE v.id = ?`, visitId);

export const formatVisitTotals = (services) => {
  const total = services.reduce((sum, s) => sum + Number(s.estimated_amount_piasters || 0), 0);
  return { total, totalLabel: formatEGP(total) };
};
