// شاشة تنفيذ الخدمات لمقدمي الخدمة غير الكشف: الأشعة بتنفّذ أشعة، والتحليل تحليل، وهكذا.
// مقدم الخدمة بيدخل كود الكشف اللي مع المشترك، يشوف الخدمات المطلوبة اللي من تخصصه،
// يستلمها، وبعد ما ينفّذها يقول إنه سلّمها للمشترك.
import express from 'express';
import { copayBpsForService } from '../lib/program-limits.js';
import { q } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { text, HttpError } from '../lib/validate.js';
import { nowIso } from '../lib/dates.js';
import { audit, notify, notifyRole } from '../lib/notify.js';
import { PROVIDER_TYPES } from '../lib/pricing.js';
import { PERFORM_CATEGORIES, categoriesForProviderType, fulfilmentState, canPerform } from '../lib/perform.js';
import { completeToothProcedure } from '../lib/dental.js';
import { computeClaim, parseAmountToPiasters, formatEGP } from '../lib/money.js';
import { refundDifference } from '../lib/ledger.js';
import { searchMembers, memberInScope } from './visits.js';

const labelOfType = (type) => PROVIDER_TYPES[type] || type;

export default function performRoutes(db) {
  const r = express.Router();

  const actingProvider = (req) => {
    if (!req.user) return null;
    if (req.user.role !== 'provider' && !(req.user.role === 'admin' && req.user.acting_as)) return null;
    return q.get(db, 'SELECT * FROM providers WHERE id = ?', req.user.provider_id) || null;
  };

  const requirePerformer = (req) => {
    const provider = actingProvider(req);
    if (!provider) throw new HttpError(403, 'Performing services is available to provider accounts.');
    const categories = categoriesForProviderType(provider.type);
    if (!categories.length) {
      throw new HttpError(403, 'This provider type does not perform services. Examinations are opened from encounters.');
    }
    return { provider, categories };
  };

  const findVisit = (rawCode) => {
    const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!code) return null;
    const direct = q.get(db, 'SELECT * FROM visits WHERE UPPER(visit_no) = ?', code);
    if (direct) return direct;
    // نقبل الكود من غير البادئة كمان (2026-0001)
    return q.get(db, 'SELECT * FROM visits WHERE UPPER(visit_no) LIKE ?', `%${code}`) || null;
  };

  // الشاشة بتبدأ من المشترك: مفيش قائمة عامة بكل الطلبات. مقدم الخدمة بيدور على المشترك،
  // وبعد ما يفتحه بيشوف طلبات المشترك ده بس، واللي من تخصصه بس.
  const serviceRows = (provider, categories, filter) => {
    const marks = categories.map(() => '?').join(',');
    const params = [...categories];
    let where = `ar.status IN ('pending','documents_requested','approved') AND s.category IN (${marks}) AND ar.member_id = ?`;
    params.push(filter.memberId);
    if (filter.visitId) { where += ' AND ar.visit_id = ?'; params.push(filter.visitId); }
    const rows = q.all(db, `SELECT ar.id, ar.request_no, ar.status, ar.received_at, ar.received_by, ar.delivered_at,
                                 ar.delivered_by, ar.visit_id, ar.created_at, ar.decided_at,
                                 s.name AS service_name, s.code AS service_code, s.category,
                                 v.visit_no, v.visit_date, v.provider_id AS encounter_provider_id,
                                 m.full_name AS member_name, m.id AS member_id,
                                 p.name AS encounter_provider_name,
                                 ru.full_name AS received_by_name, du.full_name AS delivered_by_name
                          FROM approval_requests ar
                          JOIN services s ON s.id = ar.service_id
                          JOIN users m ON m.id = ar.member_id
                          LEFT JOIN visits v ON v.id = ar.visit_id
                          LEFT JOIN providers p ON p.id = v.provider_id
                          LEFT JOIN users ru ON ru.id = ar.received_by
                          LEFT JOIN users du ON du.id = ar.delivered_by
                          WHERE ${where}
                          ORDER BY CASE WHEN ar.delivered_at IS NULL THEN 0 ELSE 1 END, ar.id DESC
                          LIMIT 200`, ...params);
    return rows.filter((row) => canPerform(provider.type, row.category))
      .map((row) => ({ ...row, state: fulfilmentState(row, row.category) }));
  };

  r.use(requireAuth);

  // ===== الشاشة بتبدأ بالبحث عن المشترك، وبعد كده خدمات المشترك ده =====
  r.get('/perform', requirePerm('visits', 'view'), (req, res) => {
    const provider = actingProvider(req);
    // الأدمن بيشوف الشاشة من غير ما يختار مقدم خدمة: بنوريه الاختيار بدل 403
    if (!provider) {
      const providers = q.all(db, "SELECT id, name, type FROM providers WHERE active = 1 AND type IN ('scan','lab','hospital','clinic') ORDER BY type, name");
      return res.render('perform/index', {
        title: 'Perform services', provider: null, categories: [], rows: [], member: null, matches: [],
        term: '', open: 0, search: '', providerTypeLabel: '', providers, visitFilter: null,
      });
    }
    const categories = categoriesForProviderType(provider.type);
    const memberId = req.query.member ? Number(req.query.member) : null;
    const term = String(req.query.member_q || '').trim().slice(0, 60);
    // خانة بحث واحدة: رقم المشترك، اسم المشترك، أو رقم الزيارة. لو دخل رقم زيارة بنفتح الزيارة على طول.
    const visit = (!memberId && term.length >= 4) ? findVisit(term) : null;
    const resolvedMemberId = memberId || (visit ? visit.member_id : null);
    const member = resolvedMemberId ? memberInScope(db, provider, resolvedMemberId) : null;
    const matches = (!member && !visit && term.length >= 2) ? searchMembers(db, provider, term) : [];
    const visitFilter = (visit && member && Number(visit.member_id) === Number(member.id)) ? visit : null;
    const rows = (member && categories.length)
      ? serviceRows(provider, categories, { memberId: member.id, visitId: visitFilter ? visitFilter.id : null })
      : [];
    const open = rows.filter((row) => row.state !== 'confirmed' && row.state !== 'awaiting_member_confirmation').length;
    res.render('perform/index', {
      title: 'Perform services',
      provider, categories, rows, member, matches, term, open, providers: [], visitFilter,
      search: req.query.code || '',
      providerTypeLabel: labelOfType(provider.type),
    });
  });

  // ===== المشترك بيدّي كود الكشف =====
  r.post('/perform/lookup', requirePerm('visits', 'view'), (req, res) => {
    const { provider, categories } = requirePerformer(req);
    const code = text(req.body.encounter_code, { field: 'encounter code', max: 40 });
    const visit = findVisit(code);
    if (!visit) {
      setFlash(db, req, `No encounter found with code ${code}.`, 'bad');
      return res.redirect('/perform');
    }
    const rows = serviceRows(provider, categories, visit.id);
    if (!rows.length) {
      const label = labelOfType(provider.type);
      setFlash(db, req, `Encounter ${visit.visit_no} has no ${label} services for this provider.`, 'warn');
      return res.redirect('/perform');
    }
    res.redirect(`/perform?member=${visit.member_id}`);
  });

  const loadRequest = (id, provider) => {
    const row = q.get(db, `SELECT ar.*, s.category, s.name AS service_name, s.code AS service_code,
                                 s.patient_share_bps, s.patient_share_cap_piasters, s.admin_fee_bps, v.visit_no
                           FROM approval_requests ar JOIN services s ON s.id = ar.service_id
                           LEFT JOIN visits v ON v.id = ar.visit_id
                           WHERE ar.id = ?`, Number(id));
    if (!row) throw new HttpError(404, 'Service request not found.');
    if (row.status !== 'approved') throw new HttpError(400, 'This service is not approved yet.');
    if (!canPerform(provider.type, row.category)) {
      throw new HttpError(403, `This service is performed by a ${labelOfType((PERFORM_CATEGORIES.includes(row.category) ? (row.category === 'Labs' ? 'lab' : row.category === 'Imaging' ? 'scan' : 'hospital') : 'provider'))}, not by ${labelOfType(provider.type)}.`);
    }
    return row;
  };

  // ===== استلمت الخدمة =====
  r.post('/perform/:id/receive', requirePerm('visits', 'edit'), (req, res) => {
    const { provider } = requirePerformer(req);
    const row = loadRequest(req.params.id, provider);
    if (row.received_by && Number(row.received_by) !== Number(req.user.id)) {
      setFlash(db, req, `${row.service_name} is already reserved by another provider.`, 'warn');
      return res.redirect(`/perform?member=${row.member_id}`);
    }
    if (row.delivered_at) {
      setFlash(db, req, 'This service was already delivered.', 'warn');
      return res.redirect(`/perform?member=${row.member_id}`);
    }
    if (!row.received_at) {
      q.run(db, 'UPDATE approval_requests SET received_at = ?, received_by = ?, updated_at = ? WHERE id = ?',
        nowIso(), req.user.id, nowIso(), row.id);
      audit(db, req.user.id, 'service.received', 'approval_request', row.id, { provider_id: provider.id });
      notify(db, row.member_id, {
        title: `Your service was received: ${row.service_name}`,
        body: `${provider.name} received the service from encounter ${row.visit_no || ''}.`,
        link: '/member',
      });
    }
    setFlash(db, req, `${row.service_name} marked as received.`);
    res.redirect(`/perform?member=${row.member_id}`);
  });

  // ===== بدء الخدمة: بعد الحجز، وقبل ما المشترك يأكد الاستلام =====
  r.post('/perform/:id/start', requirePerm('visits', 'edit'), (req, res) => {
    const { provider } = requirePerformer(req);
    const row = loadRequest(req.params.id, provider);
    if (row.delivered_at) {
      setFlash(db, req, 'This service was already delivered.', 'warn');
      return res.redirect(`/perform?member=${row.member_id}`);
    }
    if (row.received_by && Number(row.received_by) !== Number(req.user.id)) {
      setFlash(db, req, `${row.service_name} is already reserved by another provider.`, 'warn');
      return res.redirect(`/perform?member=${row.member_id}`);
    }
    if (!row.received_at) {
      throw new HttpError(409, 'Reserve the service first, then start it.');
    }
    if (!row.started_at) {
      q.run(db, 'UPDATE approval_requests SET started_at = ?, started_by = ?, updated_at = ? WHERE id = ?', nowIso(), req.user.id, nowIso(), row.id);
      audit(db, req.user.id, 'service.started', 'approval_request', row.id, { provider_id: provider.id });
    }
    setFlash(db, req, `${row.service_name} started. The member confirms receipt next.`);
    res.redirect(302, `/perform?member=${row.member_id}`);
  });

  // ===== سلّمت الخدمة للمشترك =====
  r.post('/perform/:id/deliver', requirePerm('visits', 'edit'), (req, res) => {
    const { provider } = requirePerformer(req);
    const row = loadRequest(req.params.id, provider);
    if (row.received_by && Number(row.received_by) !== Number(req.user.id)) {
      setFlash(db, req, `${row.service_name} is already reserved by another provider.`, 'warn');
      return res.redirect(`/perform?member=${row.member_id}`);
    }
    if (row.delivered_at) {
      setFlash(db, req, 'This service was already delivered.', 'warn');
      return res.redirect(`/perform?member=${row.member_id}`);
    }
    // مقدم الخدمة مايقفلش الخدمة غير بعد ما المشترك يدوس "تم استلام الخدمة"
    if (!row.member_confirmed_at) {
      throw new HttpError(409, 'The member has not confirmed receiving the service yet. You can close it after their confirmation.');
    }
    // ===== إغلاق الخدمة =====
    // مقدم الخدمة مابيحددش سعر خالص: الخدمة بتتقفل بالسعر اللي الطلب اتفتح بيه (سعر التعاقد وقت الطلب).
    // تغيير السعر مسؤولية الشبكة الطبية، وبيأثر على الطلبات الجديدة بس.
    const oldShare = Number(row.patient_share_estimate_piasters || 0);
    const closePrice = Number(row.estimated_amount_piasters || row.unit_price_piasters || 0);
    const closeShare = computeClaim({
      invoicePiasters: closePrice,
      contractPricePiasters: closePrice,
      patientShareBps: copayBpsForService(db, row.member_id, { category: row.category }),
      patientShareCapPiasters: row.patient_share_cap_piasters,
      adminFeeBps: row.admin_fee_bps,
    }).patientShare;
    if (closeShare < oldShare) {
      // السعر اللي اتقفل بيه أقل من التقديري: الفرق بيرجع لرصيد المشترك
      refundDifference(db, {
        memberId: row.member_id, approvalRequestId: row.id, amountPiasters: oldShare - closeShare,
        note: 'final price below the estimate',
      });
      q.run(db, `UPDATE approval_requests SET patient_share_estimate_piasters = ?, updated_at = ? WHERE id = ?`,
        closeShare, nowIso(), row.id);
      audit(db, req.user.id, 'service.repriced', 'approval_request', row.id, { old: oldShare, next: closeShare });
    }
    const stamp = nowIso();
    q.run(db, `UPDATE approval_requests
               SET received_at = COALESCE(received_at, ?), received_by = COALESCE(received_by, ?),
                   delivered_at = ?, delivered_by = ?, updated_at = ?
               WHERE id = ?`, stamp, req.user.id, stamp, req.user.id, stamp, row.id);
    // خدمة أسنان: الإجراء بيتقفل على السن عند التسليم
    const tooth = completeToothProcedure(db, { approvalRequestId: row.id, performedBy: req.user.id });
    audit(db, req.user.id, 'service.delivered', 'approval_request', row.id, {
      provider_id: provider.id, tooth_fdi: tooth ? tooth.tooth_fdi : null,
    });
    notify(db, row.member_id, {
      title: `Your service was delivered: ${row.service_name}`,
      body: `${provider.name} completed and delivered the service from encounter ${row.visit_no || ''}. Confirm you received it.`,
      link: '/member/services',
    });
    setFlash(db, req, `${row.service_name} delivered to the member.`);
    res.redirect(`/perform?member=${row.member_id}`);
  });

  return r;
}
