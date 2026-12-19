import { normalizeCodes, assertNoConflicts, diagnosesOf } from '../lib/diagnosis.js';
import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { providerScope } from '../lib/pricing.js';
import { nowIso } from '../lib/dates.js';
import { notifyRole, audit } from '../lib/notify.js';
import { id, text, oneOf, HttpError } from '../lib/validate.js';
import { parseAmountToPiasters } from '../lib/money.js';
import { resolveDiagnosisCode, getIcd10 } from '../db/icd10.js';
import { resolveCoverage, COVERAGE } from '../lib/coverage.js';
import { isExamination } from '../lib/perform.js';
import { nextBatchNo, invoiceNoFor, nextCode } from '../lib/codes.js';
import { docsFor } from './documents.js';
import { DEDUCTION_CATEGORIES, DEDUCTION_STATUS, deductionsFor, deductionTotals, refreshBatchDeductions } from '../lib/deductions.js';
import { claimConfirmed, unconfirmedClaims } from '../lib/settlement.js';
import {
  VISIT_STATUS, REQUEST_STATUS, createVisit, addServiceToVisit, visitServices, loadVisit,
} from '../lib/visit.js';

const CLAIM_STATUS = {
  received: 'Awaiting pricing',
  calculated: 'Calculated',
  partially_paid: 'Partially paid',
  paid: 'Fully paid',
  rejected: 'Rejected',
};

const todayIso = () => new Date().toISOString().slice(0, 10);

export default function visitRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);

  const providerScopeOf = (user) => (user.role === 'provider' ? providerScope(db, user.provider_id) : null);
  const isAdmin = (user) => user.role === 'admin';
  // الأدمن بيختبر كل الشاشات، فبيعمل الكشف "نيابة عن" مقدم خدمة يختاره
  const actingProvider = (req) => {
    // مقدم خدمة حقيقي، أو أدمن شغّال بنيابة عن مقدم خدمة من مفتاح "الاختبار كمقدم خدمة"
    if (req.user.provider_id && (req.user.role === 'provider' || req.user.acting_as)) {
      return q.get(db, 'SELECT * FROM providers WHERE id = ?', req.user.provider_id);
    }
    const pid = Number(req.body.provider_id || req.query.provider || 0);
    if (!pid) return null;
    return q.get(db, 'SELECT * FROM providers WHERE id = ? AND active = 1', pid);
  };
  const canOpenEncounter = (user) => user.role === 'provider' || user.role === 'admin';
  const canSeeVisit = (user, visit) => {
    if (user.role === 'member') return Number(visit.member_id) === Number(user.id);
    if (user.role === 'provider') return providerScopeOf(user).includes(Number(visit.provider_id));
    return ['approvals', 'claims', 'admin'].includes(user.role);
  };

  // ===== Encounter list =====
  r.get('/visits', requirePerm('visits', 'view'), (req, res) => {
    const user = req.user;
    const filters = [];
    const params = [];
    if (user.role === 'member') { filters.push('v.member_id = ?'); params.push(user.id); }
    if (user.role === 'provider') {
      const scope = providerScopeOf(user);
      filters.push(`v.provider_id IN (${scope.map(() => '?').join(',')})`);
      params.push(...scope);
    }
    const status = ['open', 'closed'].includes(String(req.query.status)) ? String(req.query.status) : '';
    if (status) { filters.push('v.status = ?'); params.push(status); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = q.all(db, `
      SELECT v.*, m.full_name AS member_name, m.employee_no, p.name AS provider_name, p.type AS provider_type,
             d.full_name AS doctor_name,
             (SELECT COUNT(*) FROM approval_requests ar WHERE ar.visit_id = v.id) AS services_count,
             (SELECT COALESCE(SUM(ar.estimated_amount_piasters), 0) FROM approval_requests ar WHERE ar.visit_id = v.id) AS total_piasters,
             (SELECT COUNT(*) FROM claims c JOIN approval_requests ar2 ON ar2.id = c.approval_request_id WHERE ar2.visit_id = v.id) AS claims_count
      FROM visits v
      JOIN users m ON m.id = v.member_id
      JOIN providers p ON p.id = v.provider_id
      LEFT JOIN users d ON d.id = v.doctor_id
      ${where}
      ORDER BY v.visit_date DESC, v.id DESC LIMIT 200`, ...params);
    const counts = q.get(db, `SELECT
        SUM(CASE WHEN v.status = 'open' THEN 1 ELSE 0 END) AS open,
        COUNT(*) AS total
      FROM visits v ${where}`, ...params);
    res.render('visits/list', {
      title: 'Encounters',
      rows, status, counts: counts || {},
      VISIT_STATUS,
      canCreate: canOpenEncounter(user),
    });
  });

  // ===== Member search (server-side, inside the provider scope) =====
  // البحث بالرقم الوظيفي أو الاسم، على السيرفر وبحد أقصى 20 نتيجة، عشان يشتغل مع عشرات الآلاف من الأعضاء.
  r.get('/visits/members', requirePerm('visits', 'view'), (req, res) => {
    if (!canOpenEncounter(req.user)) throw new HttpError(403, 'Opening encounters is available to provider accounts.');
    const provider = actingProvider(req);
    const term = String(req.query.q || '').trim().slice(0, 60);
    // الأدمن من غير مقدم خدمة بيشوف كل الأعضاء المشمولين، ومقدم الخدمة بيشوف نطاقه (ونفس النتيجة، بس
    // اللي عالجهم قبل كده بيطلعوا الأول). مفيش حالة ترجع فاضي بسبب غياب مقدم الخدمة.
    const rows = searchMembers(db, provider, term);
    res.json({ term, count: rows.length, members: rows, scope: provider ? 'provider' : 'admin' });
  });

  // ===== بحث الخدمات والأدوية في فورم الكشف =====
  // خدمات الأسنان بتظهر لتخصص الأسنان بس، وباقي الخدمات مقسومة: تحاليل، أشعة، خدمات أخرى.
  r.get('/visits/services', requirePerm('visits', 'view'), (req, res) => {
    const provider = actingProvider(req);
    const specialtyId = Number(req.query.specialty || (provider && provider.specialty_id) || 0);
    const specialty = specialtyId ? q.get(db, 'SELECT * FROM specialties WHERE id = ?', specialtyId) : null;
    const dental = isDentistrySpecialty(specialty);
    const term = String(req.query.q || '').trim().slice(0, 60);
    if (term.length < 2) return res.json({ term, groups: emptyGroups(dental) });

    const like = '%' + term.toLowerCase() + '%';
    const rows = q.all(db, `SELECT id, code, name, category FROM services
      WHERE active = 1 AND (LOWER(name) LIKE ? OR LOWER(code) LIKE ?)
      ORDER BY category, name LIMIT 40`, like, like);
    const groups = emptyGroups(dental);
    for (const row of rows) {
      if (row.category === 'Dental') {
        if (dental) groups.dental.push(row);
        continue;
      }
      if (row.category === 'Labs') groups.labs.push(row);
      else if (row.category === 'Imaging') groups.imaging.push(row);
      else groups.other.push(row);
    }

    // الأدوية: بحث بالمادة الفعالة أو الاسم التجاري
    const hasDrugs = db.driver === 'pg'
      ? Boolean(q.get(db, "SELECT to_regclass('public.drugs') AS t"))
      : Boolean(q.get(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'drugs'"));
    if (hasDrugs) {
      groups.drugs = q.all(db, `SELECT id, code, trade_name, active_ingredient, form, strength
        FROM drugs WHERE active = 1 AND (LOWER(trade_name) LIKE ? OR LOWER(active_ingredient) LIKE ?)
        ORDER BY trade_name LIMIT 20`, like, like);
    }
    res.json({ term, dental, groups });
  });

  // ===== New encounter =====
  r.get('/visits/new', requirePerm('visits', 'view'), (req, res) => {
    if (!canOpenEncounter(req.user)) throw new HttpError(403, 'Opening encounters is available to provider accounts.');
    const provider = actingProvider(req);
    const providers = isAdmin(req.user)
      ? q.all(db, "SELECT * FROM providers WHERE active = 1 ORDER BY type, name") : [];
    // مفيش قائمة أعضاء محمّلة: البحث بيتم على السيرفر (GET /visits/members) عشان يشتغل مع عشرات الآلاف
    const members = [];
    const specialties = q.all(db, 'SELECT * FROM specialties WHERE active = 1 ORDER BY name');
    // خدمات الأسنان تظهر لتخصص الأسنان بس
    const chosenSpecialty = provider && provider.type === 'doctor'
      ? q.get(db, 'SELECT * FROM specialties WHERE id = ?', provider.specialty_id)
      : (req.query.specialty ? q.get(db, 'SELECT * FROM specialties WHERE id = ?', Number(req.query.specialty)) : null);
    const dentalAllowed = isDentistrySpecialty(chosenSpecialty);
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name')
      .filter((x) => dentalAllowed || x.category !== 'Dental');
    res.render('visits/new', {
      dentalAllowed,
      title: 'New encounter',
      provider, providers, members, services, form: {}, error: null, today: todayIso(), presetMember: null,
      specialties, fixedSpecialtyId: provider && provider.type === 'doctor' ? provider.specialty_id : null, COVERAGE,
      needsProvider: !provider,
    });
  });

  r.post('/visits', requirePerm('visits', 'create'), (req, res) => {
    if (!canOpenEncounter(req.user)) throw new HttpError(403, 'Opening encounters is available to provider accounts.');
    const provider = actingProvider(req);
    if (!provider) throw new HttpError(400, 'Choose the provider this encounter belongs to.');
    const members = [];
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    const specialties = q.all(db, 'SELECT * FROM specialties WHERE active = 1 ORDER BY name');
    const fixedSpecialtyId = provider.type === 'doctor' ? provider.specialty_id : null;
    const render = (error) => res.status(400).render('visits/new', {
      title: 'New encounter', provider, members, services, form: req.body, error, today: todayIso(),
      specialties, fixedSpecialtyId, COVERAGE, needsProvider: false, providers: [],
      presetMember: provider && req.body.member_id ? memberInScope(db, provider, req.body.member_id) : null,
    });

    let memberId; let visitDate; let complaint; let diagnosis; let plan; let diagnosisCode; let diagnosisCodes; let specialtyId;
    try {
      memberId = id(req.body.member_id, { field: 'member' });
      visitDate = text(req.body.visit_date, { field: 'encounter date', max: 10 });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(visitDate)) throw new HttpError(400, 'The encounter date is not valid.');
      complaint = String(req.body.complaint || '').trim().slice(0, 500) || null;
      diagnosis = String(req.body.diagnosis || '').trim().slice(0, 900) || null;
      plan = String(req.body.plan || '').trim().slice(0, 1200) || null;
      const rawCodes = normalizeCodes(req.body.diagnosis_code);
      if (!rawCodes.length) throw new HttpError(400, 'Choose an ICD-10 diagnosis from the list.');
      diagnosisCodes = rawCodes.map((code) => resolveDiagnosisCode(db, code, { required: true }));
      assertNoConflicts(db, diagnosisCodes, req.locale);
      diagnosisCode = diagnosisCodes[0];
      const chosenSpecialty = provider.type === 'doctor'
        ? provider.specialty_id
        : (req.body.specialty_id ? id(req.body.specialty_id, { field: 'specialty' }) : null);
      if (provider.type !== 'doctor' && !chosenSpecialty) {
        throw new HttpError(400, 'Choose the specialty this encounter was run under.');
      }
      if (chosenSpecialty && !q.get(db, 'SELECT id FROM specialties WHERE id = ? AND active = 1', chosenSpecialty)) {
        throw new HttpError(400, 'The selected specialty is not available.');
      }
      specialtyId = chosenSpecialty;
      if (!diagnosis && !plan && !complaint) throw new HttpError(400, 'Enter the complaint, diagnosis or treatment plan.');
    } catch (err) {
      return render(msgFor(req)(err.message, err.params));
    }
    const member = memberInScope(db, provider, memberId);
    if (!member) {
      return render('Member not found.');
    }

    const toothFdi = req.body.tooth_fdi ? Number(req.body.tooth_fdi) : null;
    // الأدوية المختارة من البحث: دواء + مدة + جرعة
    const drugLines = (Array.isArray(req.body.drug_lines) ? req.body.drug_lines : [req.body.drug_lines])
      .flatMap((x) => String(x == null ? '' : x).split('\n'))
      .map((x) => x.trim().slice(0, 200))
      .filter(Boolean);
    const raw = req.body.service_ids;
    const serviceIds = [...new Set((Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0))];

    // Follow-up rule: free within 7 days of the previous matching encounter (same doctor, or same specialty in the same hospital)
    const coverageInfo = resolveCoverage(db, { memberId, provider, specialtyId, visitDate });

    // تعارض الأسنان بيرجع للفورم برسالة مفهومة بدل صفحة خطأ
    let created;
    try {
      created = tx(db, () => {
        const visit = createVisit(db, {
          memberId, providerId: provider.id, doctorId: req.user.id, visitDate,
          complaint, diagnosis, diagnosisCode, diagnosisCodes, plan, userId: req.user.id,
          specialtyId, coverage: coverageInfo.coverage, followUpOfVisitId: coverageInfo.followUpOfVisitId,
        });
        const rows = [];
        for (const sid of serviceIds) {
          const service = services.find((s) => Number(s.id) === Number(sid));
          if (!service) continue;
          rows.push(addServiceToVisit(db, {
            visit: { ...visit, member_id: memberId, diagnosis, plan, visit_no: visit.visitNo, diagnosis_code: diagnosisCode, coverage: coverageInfo.coverage },
            service, providerId: provider.id, userId: req.user.id, toothFdi,
          }));
        }
        // كل دواء مختار من البحث بيبقى سطر صرف مستقل بالمدة والجرعة
        const drugService = q.get(db, "SELECT * FROM services WHERE category = 'Drugs' AND active = 1 ORDER BY id LIMIT 1");
        if (drugService) {
          for (const line of drugLines) {
            rows.push(addServiceToVisit(db, {
              visit: { ...visit, member_id: memberId, diagnosis, plan, visit_no: visit.visitNo, diagnosis_code: diagnosisCode, coverage: coverageInfo.coverage },
              service: drugService, providerId: provider.id, userId: req.user.id, note: 'Drug: ' + line,
            }));
          }
        }
        notifyRole(db, 'claims', {
          title: 'New encounter',
          body: `Encounter ${visit.visitNo} for member ${member.full_name} — ${rows.length} service(s).`,
          link: `/visits/${visit.id}`,
        });
        return { ...visit, rows, coverage: coverageInfo.coverage };
      });
    } catch (err) {
      if (err instanceof HttpError) return render(msgFor(req)(err.message, err.params));
      throw err;
    }

    const coverageNote = created.coverage === 'free_follow_up'
      ? ' Free follow-up consultation — the consultation is not chargeable.'
      : '';
    setFlash(db, req, (created.rows.length
      ? msgFor(req)('Encounter {no} opened with {count} service(s).', { no: created.visitNo, count: created.rows.length })
      : msgFor(req)('Encounter {no} opened.', { no: created.visitNo })) + coverageNote);
    res.redirect(303, `/visits/${created.id}`);
  });

  // ===== Encounter details =====
  r.get('/visits/:id', requirePerm('visits', 'view'), (req, res) => {
    const vid = id(req.params.id, { field: 'encounter' });
    const visit = loadVisit(db, vid);
    if (!visit) throw new HttpError(404, 'Encounter not found.');
    if (!canSeeVisit(req.user, visit)) throw new HttpError(404, 'Encounter not found.');
    const services = visitServices(db, vid);
    const servicesCatalog = req.user.role === 'provider'
      ? q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name') : [];
    // قيمة الكشف = رسوم الكشف بس. الخدمات التانية (أشعة/تحليل/...) بتتحاسب وتتطالب عند مقدم الخدمة
    // اللي بينفّذها، فمابتتضافش على حساب الكشف.
    const isExam = (row) => isExamination(row.category);
    const totals = services.filter(isExam).reduce((sum, s) => sum + Number(s.estimated_amount_piasters || 0), 0);
    const servicesElsewhere = services.filter((row) => !isExam(row))
      .reduce((sum, s) => sum + Number(s.estimated_amount_piasters || 0), 0);
    const diagnosisItem = visit.diagnosis_code ? getIcd10(db, visit.diagnosis_code) : null;
    const diagnosisRows = diagnosesOf(db, visit.id);
    res.render('visits/detail', {
      title: visit.visit_no,
      visit, services, totals, servicesElsewhere, VISIT_STATUS, REQUEST_STATUS, CLAIM_STATUS, diagnosisItem, diagnosisRows, COVERAGE,
      servicesCatalog,
      canOrder: (req.user.role === 'provider'
        ? providerScopeOf(req.user).includes(Number(visit.provider_id))
        : isAdmin(req.user))
        && visit.status === 'open',
      isStaff: ['approvals', 'claims', 'admin'].includes(req.user.role),
    });
  });

  // Add a service to an existing encounter
  // ===== Print / PDF copy for the patient =====
  r.get('/visits/:id/print', requirePerm('visits', 'view'), (req, res) => {
    const vid = id(req.params.id, { field: 'encounter' });
    const visit = loadVisit(db, vid);
    if (!visit) throw new HttpError(404, 'Encounter not found.');
    if (!canSeeVisit(req.user, visit)) throw new HttpError(404, 'Encounter not found.');
    const services = visitServices(db, vid);
    const totals = services.filter((row) => isExamination(row.category))
      .reduce((sum, s) => sum + Number(s.estimated_amount_piasters || 0), 0);
    const servicesElsewhere = services.filter((row) => !isExamination(row.category))
      .reduce((sum, s) => sum + Number(s.estimated_amount_piasters || 0), 0);
    res.render('visits/print', {
      title: visit.visit_no,
      visit, services, totals, servicesElsewhere, COVERAGE,
      diagnosisItem: visit.diagnosis_code ? getIcd10(db, visit.diagnosis_code) : null,
      diagnosisRows: diagnosesOf(db, visit.id),
      printedAt: nowIso(),
    });
  });

  r.post('/visits/:id/services', requirePerm('visits', 'edit'), (req, res) => {
    if (!canOpenEncounter(req.user)) throw new HttpError(403, 'Adding services is available to provider accounts.');
    const vid = id(req.params.id, { field: 'encounter' });
    const visit = loadVisit(db, vid);
    if (!visit) throw new HttpError(404, 'Encounter not found.');
    if (!providerScopeOf(req.user).includes(Number(visit.provider_id))) {
      throw new HttpError(404, 'Encounter not found.');
    }
    if (visit.status === 'closed') throw new HttpError(409, 'The encounter is closed; services cannot be added.');
    const service = q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', id(req.body.service_id, { field: 'service' }));
    if (!service) throw new HttpError(404, 'Service not found.');
    const note = String(req.body.note || '').trim().slice(0, 300) || null;
    const added = tx(db, () => addServiceToVisit(db, {
      visit, service, providerId: visit.provider_id, userId: req.user.id, note,
    }));
    setFlash(db, req, added.claimNo
      ? msgFor(req)('{service} added, service code {code} and claim {claim}.', { service: service.name, code: added.serviceCode, claim: added.claimNo })
      : msgFor(req)('{service} added, service code {code}.', { service: service.name, code: added.serviceCode }));
    res.redirect(303, `/visits/${vid}`);
  });

  // Close the encounter
  r.post('/visits/:id/close', requirePerm('visits', 'edit'), (req, res) => {
    if (!canOpenEncounter(req.user)) throw new HttpError(403, 'Closing an encounter is available to provider accounts.');
    const vid = id(req.params.id, { field: 'encounter' });
    const visit = loadVisit(db, vid);
    if (!visit) throw new HttpError(404, 'Encounter not found.');
    if (!providerScopeOf(req.user).includes(Number(visit.provider_id))) throw new HttpError(404, 'Encounter not found.');
    q.run(db, "UPDATE visits SET status = 'closed', updated_at = ? WHERE id = ?", nowIso(), vid);
    audit(db, req.user.id, 'visit.closed', 'visit', vid, { visit_no: visit.visit_no });
    setFlash(db, req, msgFor(req)('Encounter {no} closed.', { no: visit.visit_no }));
    res.redirect(303, `/visits/${vid}`);
  });

  // ===== Claim submission batch =====
  r.get('/batches', requirePerm('visits', 'view'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'Claim batches are available to provider accounts.');
    const scope = providerScopeOf(req.user);
    const m = scope.map(() => '?').join(',');
    const pending = q.all(db, `
      SELECT c.*, s.name AS service_name, m2.full_name AS member_name, m2.employee_no,
             ar.service_code, ar.request_no, v.visit_no, v.id AS visit_id, p.name AS provider_name
      FROM claims c
      JOIN services s ON s.id = c.service_id
      JOIN users m2 ON m2.id = c.member_id
      JOIN approval_requests ar ON ar.id = c.approval_request_id
      JOIN providers p ON p.id = c.provider_id
      LEFT JOIN visits v ON v.id = ar.visit_id
      WHERE c.provider_id IN (${m}) AND c.batch_id IS NULL
        AND c.status IN ('received','calculated')
        AND ar.delivered_at IS NOT NULL AND ar.member_confirmed_at IS NOT NULL
      ORDER BY v.visit_date DESC, c.id ASC`, ...scope);
    const batches = q.all(db, `
      SELECT cb.*, u.full_name AS created_by_name,
             (SELECT COUNT(*) FROM claims c WHERE c.batch_id = cb.id) AS claims_count,
             (SELECT COALESCE(SUM(c.invoice_amount_piasters), 0) FROM claims c WHERE c.batch_id = cb.id) AS total_piasters
      FROM claim_batches cb
      LEFT JOIN users u ON u.id = cb.created_by
      WHERE cb.provider_id IN (${m})
      ORDER BY cb.created_at DESC, cb.id DESC LIMIT 50`, ...scope);
    const batchClaims = q.all(db, `
      SELECT c.*, s.name AS service_name, m2.full_name AS member_name, ar.service_code, v.visit_no
      FROM claims c
      JOIN services s ON s.id = c.service_id
      JOIN users m2 ON m2.id = c.member_id
      JOIN approval_requests ar ON ar.id = c.approval_request_id
      LEFT JOIN visits v ON v.id = ar.visit_id
      WHERE c.batch_id IS NOT NULL AND c.provider_id IN (${m})
      ORDER BY c.batch_id DESC, c.batch_position ASC`, ...scope);
    const sentDeductions = q.all(db, `SELECT d.*, cb.batch_no, c.invoice_no, c.claim_no
      FROM claim_deductions d
      JOIN claim_batches cb ON cb.id = d.batch_id
      LEFT JOIN claims c ON c.id = d.claim_id
      WHERE cb.provider_id IN (${m}) AND d.status IN ('with_provider','with_claims')
      ORDER BY d.id DESC`, ...scope);
    res.render('visits/batches', {
      title: 'Claim batches', pending, batches, batchClaims, sentDeductions, CLAIM_STATUS,
      deductionCategories: DEDUCTION_CATEGORIES, deductionStatus: DEDUCTION_STATUS,
    });
  });

  // ===== المطالبة المجمعة عند مقدم الخدمة: قراءة بس + الرد على الاستقطاع =====
  r.get('/batches/:id', requirePerm('visits', 'view'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'Claim batches are available to provider accounts.');
    const scope = providerScopeOf(req.user);
    const batch = q.get(db, `SELECT cb.*, u.full_name AS sent_by_name FROM claim_batches cb
                             LEFT JOIN users u ON u.id = cb.created_by
                             WHERE cb.id = ? AND cb.provider_id IN (${scope.map(() => '?').join(',')})`,
      Number(req.params.id), ...scope);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    const claims = q.all(db, `SELECT c.*, s.name AS service_name, m.full_name AS member_name, ar.service_code
      FROM claims c JOIN services s ON s.id = c.service_id JOIN users m ON m.id = c.member_id
      JOIN approval_requests ar ON ar.id = c.approval_request_id
      WHERE c.batch_id = ? ORDER BY c.batch_position, c.id`, batch.id);
    const deductions = deductionsFor(db, batch.id);
    const notices = q.all(db, `SELECT * FROM deduction_notices WHERE batch_id = ? ORDER BY id DESC`, batch.id);
    const waitingConfirm = unconfirmedClaims(db, batch.id);
    res.render('visits/batch', {
      title: batch.batch_no, batch, claims, deductions, notices, waitingConfirm, deductionTotals: deductionTotals(deductions),
      deductionCategories: DEDUCTION_CATEGORIES, deductionStatus: DEDUCTION_STATUS,
      docs: docsFor(db, 'claim', claims[0] ? claims[0].id : 0),
    });
  });

  // رد مقدم الخدمة على الاستقطاع: قبول، أو رفض بسبب مربوط بالاستقطاع نفسه
  r.post('/batches/:id/deductions/:did/respond', requirePerm('visits', 'create'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'Claim batches are available to provider accounts.');
    const scope = providerScopeOf(req.user);
    const batch = q.get(db, `SELECT * FROM claim_batches WHERE id = ? AND provider_id IN (${scope.map(() => '?').join(',')})`,
      Number(req.params.id), ...scope);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    const row = q.get(db, 'SELECT * FROM claim_deductions WHERE id = ? AND batch_id = ?', Number(req.params.did), batch.id);
    if (!row) throw new HttpError(404, 'Deduction not found.');
    if (row.status !== 'with_provider') throw new HttpError(409, 'This deduction is not waiting for your response.');
    const action = oneOf(req.body.action, ['accept', 'reject'], { field: 'response' });
    const response = String(req.body.response || '').trim().slice(0, 1000);
    if (action === 'reject' && response.length < 5) {
      throw new HttpError(400, 'A rejection must answer the deduction reason itself.');
    }
    if (action === 'reject' && row.category === 'documents') {
      const attached = q.get(db, `SELECT COUNT(*) AS n FROM documents WHERE entity_type = 'claim' AND entity_id = ? AND status IN ('received','accepted')`, row.claim_id);
      if (!Number(attached.n || 0)) throw new HttpError(400, 'Upload the missing documents first, then reject the deduction.');
    }
    const at = nowIso();
    tx(db, () => {
      q.run(db, `UPDATE claim_deductions SET status = 'with_claims', provider_action = ?, provider_response = ?, provider_responded_by = ?, provider_responded_at = ? WHERE id = ?`,
        action, response || null, req.user.id, at, row.id);
      refreshBatchDeductions(db, batch.id, at);
      audit(db, req.user.id, 'claim.deduction_responded', 'claim_deduction', row.id, { action });
      notifyRole(db, 'claims', {
        title: `رد مقدم الخدمة على استقطاع ${batch.batch_no}`,
        body: `${action === 'accept' ? 'قبل الاستقطاع' : 'رفض الاستقطاع ورد على السبب'} — ${(row.amount_piasters / 100).toFixed(2)} EGP.`,
        link: `/claims/batch/${batch.id}`,
      });
    });
    setFlash(db, req, msgFor(req)('Your response was sent to claims.'));
    res.redirect(303, `/batches/${batch.id}`);
  });

  // ===== مقدم الخدمة بيصدر إشعار خصم كمستند برقمه وتاريخه =====
  r.post('/batches/:id/deduction-notices', requirePerm('visits', 'create'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'Deduction notices are issued by provider accounts.');
    const scope = providerScopeOf(req.user);
    const batch = q.get(db, `SELECT * FROM claim_batches WHERE id = ? AND provider_id IN (${scope.map(() => '?').join(',')})`,
      Number(req.params.id), ...scope);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    const category = oneOf(req.body.category, Object.keys(DEDUCTION_CATEGORIES), { field: 'deduction type' });
    const amount = parseAmountToPiasters(req.body.amount);
    if (!amount || amount <= 0) throw new HttpError(400, 'The notice amount is not valid.');
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (reason.length < 5) throw new HttpError(400, 'Write the reason on the notice.');
    const at = nowIso();
    const noticeNo = nextCode(db, { table: 'deduction_notices', column: 'notice_no', prefix: 'DN' });
    const ins = q.run(db, `INSERT INTO deduction_notices (notice_no, batch_id, kind, amount_piasters, reason_code, note, created_by, created_at)
                           VALUES (?,?,?,?,?,?,?,?)`,
      noticeNo, batch.id, category, amount, category, reason, req.user.id, at);
    audit(db, req.user.id, 'deduction_notice.issued', 'deduction_notice', ins.lastId, { notice_no: noticeNo, amount });
    notifyRole(db, 'claims', {
      title: `إشعار خصم من مقدم الخدمة على ${batch.batch_no}`,
      body: `إشعار ${noticeNo} بمبلغ ${(amount / 100).toFixed(2)} EGP — ${DEDUCTION_CATEGORIES[category].labelAr}.`,
      link: `/claims/batch/${batch.id}`,
    });
    setFlash(db, req, `إشعار الخصم ${noticeNo} اتسجل على ${batch.batch_no}.`);
    res.redirect(303, `/batches/${batch.id}/deduction-notices/${ins.lastId}`);
  });

  // المستند نفسه: صفحة للطباعة
  r.get('/batches/:id/deduction-notices/:nid', requirePerm('visits', 'view'), (req, res) => {
    const scope = providerScopeOf(req.user);
    const batch = q.get(db, `SELECT cb.*, p.name AS provider_name FROM claim_batches cb JOIN providers p ON p.id = cb.provider_id
                             WHERE cb.id = ? AND cb.provider_id IN (${scope.map(() => '?').join(',')})`,
      Number(req.params.id), ...scope);
    if (!batch) throw new HttpError(404, 'Consolidated claim not found.');
    const notice = q.get(db, `SELECT dn.*, u.full_name AS issued_by_name FROM deduction_notices dn
                              LEFT JOIN users u ON u.id = dn.created_by
                              WHERE dn.id = ? AND dn.batch_id = ?`, Number(req.params.nid), batch.id);
    if (!notice) throw new HttpError(404, 'Deduction notice not found.');
    res.render('visits/deduction-notice', {
      title: notice.notice_no, batch, notice,
      categoryLabel: DEDUCTION_CATEGORIES[notice.kind] ? DEDUCTION_CATEGORIES[notice.kind].labelAr : notice.kind,
    });
  });

  r.post('/batches', requirePerm('visits', 'create'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'Claim batches are available to provider accounts.');
    const scope = providerScopeOf(req.user);
    const raw = req.body.claim_ids;
    const claimIds = [...new Set((Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0))];
    if (!claimIds.length) throw new HttpError(400, 'Select at least one service for the batch.');
    const marks = claimIds.map(() => '?').join(',');
    const claims = q.all(db, `SELECT * FROM claims WHERE id IN (${marks}) AND provider_id IN (${scope.map(() => '?').join(',')})
                              AND batch_id IS NULL AND status IN ('received','calculated')
                              ORDER BY id ASC`, ...claimIds, ...scope);
    if (!claims.length) throw new HttpError(400, 'The selected services are not available for a batch (they may already have been submitted).');
    // الخدمة لازم تكون متسلّمة والمشترك أكد استلامها قبل ما تدخل الدفعة
    const waiting = claims.filter((c) => !claimConfirmed(db, c.id));
    if (waiting.length) {
      throw new HttpError(409, `مش ممكن تحط في الدفعة خدمات لسه مستنية تأكيد المشترك: ${waiting.map((c) => c.claim_no).join(' · ')}.`);
    }
    const note = String(req.body.note || '').trim().slice(0, 300) || null;

    const created = tx(db, () => {
      const batchNo = nextBatchNo(db);
      const ins = q.run(db, `INSERT INTO claim_batches (batch_no, provider_id, note, created_by, created_at, status, updated_at)
                             VALUES (?,?,?,?,?,?,?)`, batchNo, req.user.provider_id, note, req.user.id, nowIso(), 'procedural', nowIso());
      claims.forEach((claim, index) => {
        const position = index + 1;
        q.run(db, 'UPDATE claims SET batch_id = ?, batch_position = ?, invoice_no = ?, updated_at = ? WHERE id = ?',
          ins.lastId, position, invoiceNoFor(batchNo, position), nowIso(), claim.id);
      });
      audit(db, req.user.id, 'claims.batch_submitted', 'claim_batch', ins.lastId,
        { batch_no: batchNo, claims: claims.map((c) => c.claim_no) });
      notifyRole(db, 'claims', {
        title: `New claim batch ${batchNo}`,
        body: `${claims.length} service(s) submitted by ${q.get(db, 'SELECT name FROM providers WHERE id = ?', req.user.provider_id)?.name || 'the provider'}.`,
        link: '/claims',
      });
      return { id: ins.lastId, batchNo, count: claims.length };
    });

    setFlash(db, req, msgFor(req)('Batch {no} submitted, {count} service(s) with sequential invoice numbers.', { no: created.batchNo, count: created.count }));
    res.redirect(303, '/batches');
  });

  // ===== Code links: service code and encounter code =====
  r.get('/v/:code', (req, res) => {
    const visit = q.get(db, 'SELECT * FROM visits WHERE visit_no = ?', String(req.params.code || '').trim());
    if (!visit) throw new HttpError(404, 'Encounter code not found.');
    if (!canSeeVisit(req.user, visit)) throw new HttpError(404, 'Encounter code not found.');
    res.redirect(303, `/visits/${visit.id}`);
  });

  r.get('/s/:code', (req, res) => {
    const code = String(req.params.code || '').trim();
    const row = q.get(db, `SELECT ar.*, c.id AS claim_id FROM approval_requests ar
                           LEFT JOIN claims c ON c.approval_request_id = ar.id
                           WHERE ar.service_code = ? OR ar.request_no = ?`, code, code);
    if (!row) throw new HttpError(404, 'Service code not found.');
    const visit = row.visit_id ? q.get(db, 'SELECT * FROM visits WHERE id = ?', row.visit_id) : null;
    if (visit && !canSeeVisit(req.user, visit)) throw new HttpError(404, 'Service code not found.');
    const role = req.user.role;
    if (role === 'member') {
    if (Number(row.member_id) !== Number(req.user.id)) throw new HttpError(404, 'Service code not found.');
      return res.redirect(303, `/member/requests/${row.id}`);
    }
    if (role === 'provider') {
      const scope = providerScopeOf(req.user);
    if (!scope.includes(Number(row.provider_id))) throw new HttpError(404, 'Service code not found.');
      return res.redirect(303, `/portal/requests/${row.id}`);
    }
    if (role === 'claims' && row.claim_id) return res.redirect(303, `/claims/${row.claim_id}`);
    return res.redirect(303, `/approvals/${row.id}`);
  });

  return r;
}

// ===== نطاق الأعضاء والبحث =====
// نطاق الطبيب = كل الأعضاء النشطين المشمولين، لأن مفيش شبكة تعاقد بين مقدم الخدمة والشركة.
// الرقم الوظيفي هو اللي بيتشارك بين العقود، فالبحث بيه بيوصل لنفس الشخص مهما كانت شركته.
const MEMBER_SEARCH_LIMIT = 20;

const SEEN_SQL = `CASE WHEN EXISTS (SELECT 1 FROM approval_requests ar WHERE ar.member_id = u.id AND ar.provider_id = ?)
    OR EXISTS (SELECT 1 FROM claims cl WHERE cl.member_id = u.id AND cl.provider_id = ?)
    OR EXISTS (SELECT 1 FROM appointments ap WHERE ap.member_id = u.id AND ap.provider_id = ?)
    OR EXISTS (SELECT 1 FROM visits v WHERE v.member_id = u.id AND v.provider_id = ?)
  THEN 1 ELSE 0 END`;

const MEMBER_FIELDS = `u.id, u.full_name, u.employee_no, u.policy_id, u.subscriber_type, u.principal_employee_no,
  comp.name AS company_name, pol.policy_no, ${SEEN_SQL} AS seen`;

const MEMBER_FROM = `FROM users u
  JOIN policies pol ON pol.id = u.policy_id AND pol.status = 'active'
  LEFT JOIN companies comp ON comp.id = pol.company_id`;

// نطاق البحث = عضو نشط ومشمول بوثيقة سارية. حساب مالوش وثيقة مش عضو في أي عقد.
const MEMBER_SCOPE = `u.role = 'member' AND u.active = 1`;

// بحث واحد بس: الرقم الوظيفي أو الاسم. النتيجة الأقرب للرقم بتيجي الأول، وبعدها اللي عالجتهم قبل كده.
export function searchMembers(db, provider, term) {
  const clean = String(term || '').trim();
  if (clean.length < 2) return [];
  const pid = provider ? Number(provider.id) : 0;
  const like = `%${clean.toLowerCase()}%`;
  const prefix = `${clean.toLowerCase()}%`;
  return q.all(db, `SELECT ${MEMBER_FIELDS} ${MEMBER_FROM}
    WHERE ${MEMBER_SCOPE}
      AND (LOWER(COALESCE(u.employee_no, '')) LIKE ? OR LOWER(u.full_name) LIKE ?)
    ORDER BY CASE
        WHEN LOWER(COALESCE(u.employee_no, '')) = ? THEN 0
        WHEN LOWER(COALESCE(u.employee_no, '')) LIKE ? THEN 1
        WHEN LOWER(u.full_name) LIKE ? THEN 2
        ELSE 3 END,
      seen DESC, u.full_name
    LIMIT ${MEMBER_SEARCH_LIMIT}`,
  pid, pid, pid, pid, like, like,
  clean.toLowerCase(), prefix, prefix);
}

// عضو واحد جوه النطاق (للتحقق وقت الحفظ، من غير تحميل القائمة كلها)
export function memberInScope(db, provider, memberId) {
  return q.get(db, `SELECT ${MEMBER_FIELDS} ${MEMBER_FROM}
    WHERE u.id = ? AND ${MEMBER_SCOPE}`,
  provider.id, provider.id, provider.id, provider.id, memberId);
}




// مجموعات البحث في فورم الكشف
function emptyGroups(dental) {
  return { labs: [], imaging: [], other: [], dental: dental ? [] : [], drugs: [] };
}

// تخصص الأسنان: الخدمات السنية بتظهر ليه بس
export function isDentistrySpecialty(specialty) {
  const name = String((specialty && specialty.name) || '').toLowerCase();
  return name.includes('dent') || name.includes('أسنان') || name.includes('اسنان');
}
