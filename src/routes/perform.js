// شاشة تنفيذ الخدمات لمقدمي الخدمة غير الكشف: الأشعة بتنفّذ أشعة، والتحليل تحليل، وهكذا.
// مقدم الخدمة بيدخل كود الكشف اللي مع المشترك، يشوف الخدمات المطلوبة اللي من تخصصه،
// يستلمها، وبعد ما ينفّذها يقول إنه سلّمها للمشترك.
import express from 'express';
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
import { refundDifference, postLedger } from '../lib/ledger.js';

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

  const serviceRows = (provider, categories, visitId) => {
    const marks = categories.map(() => '?').join(',');
    const params = [...categories];
    // الطبيب هو اللي بيطلب الخدمة، والطلب بيدخل الموافقات عادي. هنا بنعرض الطلبات اللي لسه
    // مستنية موافقة واللي اتوافق عليها، عشان مقدم الخدمة يشوف شغله من أول الطلب لحد التسليم.
    let where = `ar.status IN ('pending','documents_requested','approved') AND s.category IN (${marks})`;
    if (visitId) { where += ' AND ar.visit_id = ?'; params.push(visitId); }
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

  // ===== قائمة الشغل + بحث بكود الكشف =====
  r.get('/perform', requirePerm('visits', 'view'), (req, res) => {
    const provider = actingProvider(req);
    // الأدمن بيشوف الشاشة من غير ما يختار مقدم خدمة: بنوريه الاختيار بدل 403
    if (!provider) {
      const providers = q.all(db, "SELECT id, name, type FROM providers WHERE active = 1 AND type IN ('scan','lab','hospital','clinic') ORDER BY type, name");
      return res.render('perform/index', {
        title: 'Perform services', provider: null, categories: [], rows: [], visit: null, open: 0,
        search: '', providerTypeLabel: '', providers,
      });
    }
    const categories = categoriesForProviderType(provider.type);
    const visitId = req.query.visit ? Number(req.query.visit) : null;
    const visit = visitId ? q.get(db, `SELECT v.*, m.full_name AS member_name, p.name AS provider_name
                                       FROM visits v JOIN users m ON m.id = v.member_id
                                       JOIN providers p ON p.id = v.provider_id
                                       WHERE v.id = ?`, visitId) : null;
    const rows = categories.length ? serviceRows(provider, categories, visit ? visit.id : null) : [];
    const open = rows.filter((row) => row.state !== 'delivered').length;
    res.render('perform/index', {
      title: 'Perform services',
      provider, categories, rows, visit, open, providers: [],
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
    res.redirect(`/perform?visit=${visit.id}`);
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
    if (row.delivered_at) {
      setFlash(db, req, 'This service was already delivered.', 'warn');
      return res.redirect(`/perform?visit=${row.visit_id || ''}`);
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
    res.redirect(`/perform?visit=${row.visit_id || ''}`);
  });

  // ===== سلّمت الخدمة للمشترك =====
  r.post('/perform/:id/deliver', requirePerm('visits', 'edit'), (req, res) => {
    const { provider } = requirePerformer(req);
    const row = loadRequest(req.params.id, provider);
    if (row.delivered_at) {
      setFlash(db, req, 'This service was already delivered.', 'warn');
      return res.redirect(`/perform?visit=${row.visit_id || ''}`);
    }
    // ===== إغلاق الخدمة بالسعر النهائي =====
    // السعر إجباري من التعاقد. لو النهائي أعلى من التقديري، لازم موافقة إدارة الموافقات الطبية.
    // ولو أقل، الفرق بيرجع لرصيد المشترك كحركة استرداد.
    const finalRaw = String(req.body.final_price || '').trim();
    const oldShare = Number(row.patient_share_estimate_piasters || 0);
    if (finalRaw) {
      const finalPiasters = parseAmountToPiasters(finalRaw, { field: 'final price' });
      const finalShare = computeClaim({
        invoicePiasters: finalPiasters,
        contractPricePiasters: Number(row.unit_price_piasters) || finalPiasters,
        patientShareBps: row.patient_share_bps,
        patientShareCapPiasters: row.patient_share_cap_piasters,
        adminFeeBps: row.admin_fee_bps,
      }).patientShare;
      // المقارنة بالسعر مش بالنصيب: أي سعر نهائي فوق التقديري محتاج موافقة إدارة الموافقات الطبية
      if (finalPiasters > Number(row.estimated_amount_piasters || 0)) {
        const approved = q.get(db, `SELECT * FROM price_adjustments
          WHERE approval_request_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 1`, row.id);
        if (!approved || Number(approved.new_piasters) < finalPiasters) {
          const pending = q.get(db, `SELECT * FROM price_adjustments
            WHERE approval_request_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`, row.id);
          if (!pending || Number(pending.new_piasters) !== finalPiasters) {
            q.run(db, `INSERT INTO price_adjustments
              (approval_request_id, requested_by, old_piasters, new_piasters, reason, status, created_at)
              VALUES (?,?,?,?,?,'pending',?)`,
            row.id, req.user.id, Number(row.estimated_amount_piasters || 0), finalPiasters,
            String(req.body.price_reason || '').trim().slice(0, 300) || null, nowIso());
            notifyRole(db, 'approvals', {
              title: 'Price increase needs approval',
              body: `${row.service_name} on request ${row.request_no}: the final price is above the estimate (${formatEGP(oldShare)} → ${formatEGP(finalShare)}).`,
              link: '/approvals/price-changes',
            });
          }
          setFlash(db, req, 'The final price is above the estimate. The service stays open until the medical approvals department agrees.', 'warn');
          return res.redirect(`/perform?visit=${row.visit_id || ''}`);
        }
      } else if (finalShare > oldShare) {
        // سعر معتمد أعلى: فرق النصيب بيتحجز على رصيد المشترك
        postLedger(db, {
          memberId: row.member_id, approvalRequestId: row.id, kind: 'adjust', amountPiasters: finalShare - oldShare,
          note: 'approved price above the estimate',
        });
        q.run(db, `UPDATE approval_requests
                   SET patient_share_estimate_piasters = ?, estimated_amount_piasters = ?, unit_price_piasters = ?, updated_at = ?
                   WHERE id = ?`, finalShare, finalPiasters, finalPiasters, nowIso(), row.id);
        audit(db, req.user.id, 'service.repriced', 'approval_request', row.id, { old: oldShare, next: finalShare });
      } else if (finalShare < oldShare) {
        refundDifference(db, {
          memberId: row.member_id, approvalRequestId: row.id, amountPiasters: oldShare - finalShare,
          note: 'final price below the estimate',
        });
        q.run(db, `UPDATE approval_requests
                   SET patient_share_estimate_piasters = ?, estimated_amount_piasters = ?, unit_price_piasters = ?, updated_at = ?
                   WHERE id = ?`, finalShare, finalPiasters, finalPiasters, nowIso(), row.id);
        audit(db, req.user.id, 'service.repriced', 'approval_request', row.id, { old: oldShare, next: finalShare });
      }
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
    res.redirect(`/perform?visit=${row.visit_id || ''}`);
  });

  return r;
}
