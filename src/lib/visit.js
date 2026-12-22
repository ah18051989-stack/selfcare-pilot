import { q } from '../db/index.js';
import { copayBpsForService } from './program-limits.js';
import { HttpError } from './validate.js';
import { nowIso } from './dates.js';
import { effectivePrice } from './pricing.js';
import { computeClaim, formatEGP } from './money.js';
import { findApplicable, consumeAuth, createClaimForRequest } from './preauth.js';
import { notify, notifyRole, audit } from './notify.js';
import { nextVisitNo, nextServiceCode } from './codes.js';
import { isConsultationService } from './coverage.js';
import { assertServiceAllowed } from './policies.js';
import { getIcd10 } from '../db/icd10.js';
import { performerTypesFor, isExamination } from './perform.js';
import { isFdiTooth, toothConflict, recordToothProcedure, PROCEDURE_LABEL } from './dental.js';
import { decideServiceApproval } from './approval-rules.js';
import { chargeEstimate } from './ledger.js';

export const VISIT_STATUS = { open: 'Open', closed: 'Closed' };

export const REQUEST_STATUS = {
  pending: 'Under review',
  approved: 'Approved',
  rejected: 'Rejected',
  documents_requested: 'Documents requested',
};

// ===== Create an encounter =====
export function createVisit(db, {
  memberId, providerId, doctorId = null, visitDate, complaint = null,
  diagnosis = null, diagnosisCode = null, diagnosisCodes = null, plan = null, notes = null, userId,
  specialtyId = null, coverage = 'chargeable', followUpOfVisitId = null,
}) {
  const now = nowIso();
  const visitNo = nextVisitNo(db);
  const ins = q.run(db, `INSERT INTO visits
    (visit_no, member_id, provider_id, doctor_id, visit_date, complaint, diagnosis, diagnosis_code, plan, notes,
     specialty_id, coverage, follow_up_of_visit_id, status, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'open', ?, ?, ?)`,
  visitNo, memberId, providerId, doctorId, visitDate, complaint, diagnosis, diagnosisCode, plan, notes,
  specialtyId, coverage, followUpOfVisitId, userId, now, now);
  // كل الأكواد بتتسجل صف لكل واحد؛ الأول هو الأساسي و visits.diagnosis_code بيفضل فيه
  const codes = (Array.isArray(diagnosisCodes) && diagnosisCodes.length ? diagnosisCodes : [diagnosisCode])
    .filter(Boolean);
  codes.forEach((code, i) => {
    const item = getIcd10(db, code);
    q.run(db, `INSERT INTO visit_diagnoses (visit_id, code, name_en, is_primary, position, created_at)
               VALUES (?,?,?,?,?,?)`, ins.lastId, code, item ? item.name_en : null, i === 0 ? 1 : 0, i + 1, now);
  });
  audit(db, userId, 'visit.created', 'visit', ins.lastId,
    { visit_no: visitNo, memberId, providerId, specialtyId, coverage, followUpOfVisitId, diagnosisCodes: codes });
  return { id: ins.lastId, visitNo, diagnosisCodes: codes };
}

// ===== Add a service to the encounter =====
// Every service gets a service code, is priced from the provider price list, and uses a pre-approval when one exists.
// الخدمة بتتحاسب وتتطالب عند مقدم الخدمة اللي بينفّذها فعلاً، مش عند الطبيب اللي طلبها.
// الكشف نفسه بيفضل على الطبيب/العيادة، والأشعة على مركز الأشعة، والتحليل على المعمل... إلخ.
export function performerProviderId(db, service, encounterProviderId) {
  if (!service || isExamination(service.category)) return encounterProviderId;
  const types = performerTypesFor(service.category);
  if (!types.length) return encounterProviderId;
  const marks = types.map(() => '?').join(',');
  const row = q.get(db, `SELECT id FROM providers WHERE active = 1 AND type IN (${marks}) ORDER BY id LIMIT 1`, ...types);
  return row ? Number(row.id) : encounterProviderId;
}

export function addServiceToVisit(db, {
  visit, service, providerId, userId, note = null, source = 'visit', toothFdi = null,
}) {
  // خدمة أسنان: لازم سن بترقيم FDI، والسن اللي اتخلع أو عليه إجراء شغّال مايتعالجش تاني
  let tooth = null;
  if (Number(service.requires_tooth)) {
    if (!isFdiTooth(toothFdi)) throw new HttpError(400, 'A dental procedure must be tied to a tooth (FDI number).');
    const conflict = toothConflict(db, visit.member_id, toothFdi, service.code.split('-').pop());
    if (conflict) throw new HttpError(409, conflictMessage(conflict));
    tooth = Number(toothFdi);
  }
  // مقدم الخدمة اللي هيستلم الطلب ويطالب بيه
  const chargeProviderId = performerProviderId(db, service, providerId);
  const price = effectivePrice(db, chargeProviderId, service.id, service.contract_price_piasters);
  const estimate = computeClaim({
    invoicePiasters: price.price,
    contractPricePiasters: price.price,
    patientShareBps: copayBpsForService(db, visit.member_id, service),
    patientShareCapPiasters: service.patient_share_cap_piasters,
    adminFeeBps: service.admin_fee_bps,
  });
  // Policy gates: a valid policy, a covered service, and the right member for the service
  const memberRow = q.get(db, 'SELECT * FROM users WHERE id = ?', visit.member_id);
  if (memberRow) assertServiceAllowed(db, { service, member: memberRow });

  const preAuth = findApplicable(db, {
    memberId: visit.member_id, serviceId: service.id, providerId: chargeProviderId, amountPiasters: price.price,
  });
  // قرار الخدمة من قواعد الموافقة: تلقائي / رفض تلقائي / مراجعة، مع ربط التشخيصات وقاعدة التكرار
  const rule = decideServiceApproval(db, {
    service,
    memberId: visit.member_id,
    diagnosisCodes: [visit.diagnosis_code].filter(Boolean),
    now: new Date().toISOString(),
  });
  const autoApprove = rule.decision === 'auto_approve';
  const autoReject = rule.decision === 'auto_reject';
  const freeFollowUp = visit.coverage === 'free_follow_up' && isConsultationService(service);
  const chargePrice = freeFollowUp ? 0 : price.price;
  const now = nowIso();
  const serviceCode = nextServiceCode(db);
  const recommendation = [
    visit.diagnosis ? `Diagnosis: ${visit.diagnosis}` : null,
    visit.plan ? `Treatment plan: ${visit.plan}` : null,
    note,
  ].filter(Boolean).join('\n') || 'Service requested as part of the encounter.';

  const approver = q.get(db, 'SELECT full_name FROM users WHERE id = ?', userId);
  const coverageOfRequest = freeFollowUp ? 'free_follow_up' : (visit.coverage === 'free_follow_up' ? 'free_follow_up' : 'chargeable');
  const reasonKey = rule.reasonKey || null;
  const reasonArgs = {
    ...(rule.reasonArgs || {}),
    ...(visit.visit_no ? { visit_no: visit.visit_no } : {}),
    ...(approver && approver.full_name ? { doctor: approver.full_name } : {}),
    ...(preAuth ? { pre_auth: preAuth.auth_no } : {}),
    ...(freeFollowUp ? { free_follow_up: true } : {}),
  };
  const decisionReason = [
    rule.reason,
    `encounter ${visit.visit_no}`,
    `issued by ${approver ? approver.full_name : 'the provider account'}`,
    preAuth ? `under pre-approval ${preAuth.auth_no}` : null,
    freeFollowUp ? 'free follow-up consultation (within 7 days)' : null,
  ].filter(Boolean).join(' — ') + '.';

  // The diagnosis of an order raised on an encounter is the encounter's diagnosis: it is inherited,
  // never asked again, so an imaging request cannot drift to a different diagnosis.
  const ins = q.run(db, `INSERT INTO approval_requests
    (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
     unit_price_piasters, patient_share_estimate_piasters, status, decided_by, decided_at, decision_reason,
     decision_reason_key, decision_reason_args,
     created_by, source, visit_id, service_code, pre_auth_id, coverage, diagnosis_code, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  'TMP-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8),
  visit.member_id, service.id, chargeProviderId, recommendation, chargePrice, chargePrice, freeFollowUp ? 0 : estimate.patientShare,
  autoReject ? 'rejected' : autoApprove ? 'approved' : 'pending', autoApprove || autoReject ? userId : null,
  autoApprove || autoReject ? now : null, decisionReason,
  reasonKey, reasonKey ? JSON.stringify(reasonArgs) : null,
  userId, source, visit.id, serviceCode, preAuth ? preAuth.id : null, coverageOfRequest, visit.diagnosis_code || null, now, now);

  const requestNo = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
  q.run(db, 'UPDATE approval_requests SET request_no = ? WHERE id = ?', requestNo, ins.lastId);

  // السعر التقديري بيتحجز من رصيد المشترك لحد ما الخدمة تتقفل بالسعر النهائي
  chargeEstimate(db, {
    memberId: visit.member_id, approvalRequestId: ins.lastId, amountPiasters: freeFollowUp ? 0 : estimate.patientShare,
    note: `estimate for ${service.code}`,
  });

  let claimNo = null;
  if (autoApprove) {
    if (preAuth) consumeAuth(db, preAuth, price.price);
    const claim = createClaimForRequest(db, {
      requestId: ins.lastId, memberId: visit.member_id, providerId: chargeProviderId, serviceId: service.id,
      unitPrice: chargePrice, coverage: coverageOfRequest, userId,
    });
    claimNo = claim.claimNo;
  }

  const member = q.get(db, 'SELECT * FROM users WHERE id = ?', visit.member_id);
  notify(db, visit.member_id, {
    title: `New service on your encounter ${visit.visit_no}`,
    body: `${service.name} — service code ${serviceCode}.${autoApprove ? ' It was approved.' : autoReject ? ' It was refused.' : ' Awaiting an Approvals decision.'}`,
    link: `/visits/${visit.id}`,
  });
  if (!autoApprove && !autoReject) {
    notifyRole(db, 'approvals', {
      title: 'New service within an encounter',
      body: `${service.name} for member ${member ? member.full_name : ''} — encounter ${visit.visit_no} / service ${serviceCode}.`,
      link: `/approvals/${ins.lastId}`,
    });
  }
  audit(db, userId, 'encounter.auto_approved', 'approval_request', ins.lastId, {
    visit_no: visit.visit_no, service_code: serviceCode, service: service.code, autoApprove,
    issued_by: userId, preAuth: preAuth ? preAuth.auth_no : null, coverage: coverageOfRequest, claimNo,
  });

  if (tooth) {
    recordToothProcedure(db, {
      memberId: visit.member_id, visitId: visit.id, approvalRequestId: ins.lastId, toothFdi: tooth,
      procedureCode: service.code.split('-').pop(), status: 'approved', createdBy: userId,
      note: `${service.name} — ${tooth}`,
    });
  }

  return {
    requestId: ins.lastId, requestNo, serviceCode, claimNo, autoApprove, autoReject,
    decision: rule.decision, decisionReason: rule.reason,
    price: chargePrice, patientShare: freeFollowUp ? 0 : estimate.patientShare, coverage: coverageOfRequest,
  };
}

// ===== Encounter services =====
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
         sp.name AS specialty_name,
         fu.visit_no AS follow_up_of_visit_no, fu.visit_date AS follow_up_of_visit_date,
         (SELECT COUNT(*) FROM approval_requests ar WHERE ar.visit_id = v.id) AS services_count
  FROM visits v
  JOIN users m ON m.id = v.member_id
  JOIN providers p ON p.id = v.provider_id
  LEFT JOIN users d ON d.id = v.doctor_id
  LEFT JOIN users cu ON cu.id = v.created_by
  LEFT JOIN specialties sp ON sp.id = v.specialty_id
  LEFT JOIN visits fu ON fu.id = v.follow_up_of_visit_id
  WHERE v.id = ?`, visitId);

export const formatVisitTotals = (services) => {
  const total = services.reduce((sum, s) => sum + Number(s.estimated_amount_piasters || 0), 0);
  return { total, totalLabel: formatEGP(total) };
};

// رسالة رفض واضحة لتعارض الأسنان
export function conflictMessage(conflict) {
  const tooth = conflict.row ? conflict.row.tooth_fdi : '';
  const label = conflict.row ? (PROCEDURE_LABEL[conflict.row.procedure_code] || conflict.row.procedure_code) : '';
  if (conflict.reason === 'extracted') return 'Tooth was already extracted — no further treatment on it.';
  if (conflict.reason === 'active') return 'Tooth already has an active procedure. Finish or cancel it first.';
  return 'Tooth already had this procedure.';
}
