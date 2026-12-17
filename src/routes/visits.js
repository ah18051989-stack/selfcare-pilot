import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { providerScope } from '../lib/pricing.js';
import { nowIso } from '../lib/dates.js';
import { formatEGP } from '../lib/money.js';
import { notify, notifyRole, audit } from '../lib/notify.js';
import { id, text, HttpError } from '../lib/validate.js';
import { nextBatchNo, invoiceNoFor } from '../lib/codes.js';
import {
  VISIT_STATUS, REQUEST_STATUS, createVisit, addServiceToVisit, visitServices, loadVisit,
} from '../lib/visit.js';

const CLAIM_STATUS = {
  received: 'بانتظار التسعير',
  calculated: 'محسوبة',
  partially_paid: 'مسددة جزئيًا',
  paid: 'مسددة بالكامل',
  rejected: 'مرفوضة',
};

const todayIso = () => new Date().toISOString().slice(0, 10);

export default function visitRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);

  const providerScopeOf = (user) => (user.role === 'provider' ? providerScope(db, user.provider_id) : null);
  const canSeeVisit = (user, visit) => {
    if (user.role === 'member') return Number(visit.member_id) === Number(user.id);
    if (user.role === 'provider') return providerScopeOf(user).includes(Number(visit.provider_id));
    return ['approvals', 'claims', 'admin'].includes(user.role);
  };

  // ===== قائمة الكشوف =====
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
      title: 'الكشوف الإلكترونية',
      rows, status, counts: counts || {},
      VISIT_STATUS,
      canCreate: user.role === 'provider',
    });
  });

  // ===== كشف جديد =====
  r.get('/visits/new', requirePerm('visits', 'view'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'فتح الكشوف متاح لحساب مقدم الخدمة.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', req.user.provider_id);
    const members = membersFor(db, provider);
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    res.render('visits/new', {
      title: 'كشف إلكتروني جديد',
      provider, members, services, form: {}, error: null, today: todayIso(),
    });
  });

  r.post('/visits', requirePerm('visits', 'create'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'فتح الكشوف متاح لحساب مقدم الخدمة.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', req.user.provider_id);
    const members = membersFor(db, provider);
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    const render = (error) => res.status(400).render('visits/new', {
      title: 'كشف إلكتروني جديد', provider, members, services, form: req.body, error, today: todayIso(),
    });

    let memberId; let visitDate; let complaint; let diagnosis; let plan;
    try {
      memberId = id(req.body.member_id, { field: 'المشترك' });
      visitDate = text(req.body.visit_date, { field: 'تاريخ الكشف', max: 10 });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(visitDate)) throw new HttpError(400, 'تاريخ الكشف غير صحيح.');
      complaint = String(req.body.complaint || '').trim().slice(0, 500) || null;
      diagnosis = String(req.body.diagnosis || '').trim().slice(0, 900) || null;
      plan = String(req.body.plan || '').trim().slice(0, 1200) || null;
      if (!diagnosis && !plan && !complaint) throw new HttpError(400, 'اكتب الشكوى أو التشخيص أو خطة العلاج.');
    } catch (err) {
      return render(err.message);
    }
    const member = members.find((m) => Number(m.id) === Number(memberId));
    if (!member) {
      return render(provider.type === 'doctor'
        ? 'المشترك ده مش من مشتركيك. الطبيب بيفتح كشف للمشتركين اللي ليهم طلب أو موعد عنده.'
        : 'المشترك غير موجود.');
    }

    const raw = req.body.service_ids;
    const serviceIds = [...new Set((Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0))];

    const created = tx(db, () => {
      const visit = createVisit(db, {
        memberId, providerId: provider.id, doctorId: req.user.id, visitDate,
        complaint, diagnosis, plan, userId: req.user.id,
      });
      const rows = [];
      for (const sid of serviceIds) {
        const service = services.find((s) => Number(s.id) === Number(sid));
        if (!service) continue;
        rows.push(addServiceToVisit(db, {
          visit: { ...visit, member_id: memberId, diagnosis, plan, visit_no: visit.visitNo },
          service, providerId: provider.id, userId: req.user.id,
        }));
      }
      notifyRole(db, 'claims', {
        title: 'كشف إلكتروني جديد',
        body: `الكشف ${visit.visitNo} للمشترك ${member.full_name} — ${rows.length} خدمة.`,
        link: `/visits/${visit.id}`,
      });
      return { ...visit, rows };
    });

    setFlash(db, req, `تم فتح الكشف ${created.visitNo}${created.rows.length ? ` بـ ${created.rows.length} خدمة` : ''}.`);
    res.redirect(303, `/visits/${created.id}`);
  });

  // ===== تفاصيل كشف =====
  r.get('/visits/:id', requirePerm('visits', 'view'), (req, res) => {
    const vid = id(req.params.id, { field: 'الكشف' });
    const visit = loadVisit(db, vid);
    if (!visit) throw new HttpError(404, 'الكشف غير موجود.');
    if (!canSeeVisit(req.user, visit)) throw new HttpError(404, 'الكشف غير موجود.');
    const services = visitServices(db, vid);
    const servicesCatalog = req.user.role === 'provider'
      ? q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name') : [];
    const totals = services.reduce((sum, s) => sum + Number(s.estimated_amount_piasters || 0), 0);
    res.render('visits/detail', {
      title: visit.visit_no,
      visit, services, totals, VISIT_STATUS, REQUEST_STATUS, CLAIM_STATUS,
      servicesCatalog,
      canOrder: req.user.role === 'provider'
        && providerScopeOf(req.user).includes(Number(visit.provider_id))
        && visit.status === 'open',
      isStaff: ['approvals', 'claims', 'admin'].includes(req.user.role),
    });
  });

  // إضافة خدمة على كشف قائم
  r.post('/visits/:id/services', requirePerm('visits', 'edit'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'إضافة الخدمات متاحة لحساب مقدم الخدمة.');
    const vid = id(req.params.id, { field: 'الكشف' });
    const visit = loadVisit(db, vid);
    if (!visit) throw new HttpError(404, 'الكشف غير موجود.');
    if (!providerScopeOf(req.user).includes(Number(visit.provider_id))) {
      throw new HttpError(404, 'الكشف غير موجود.');
    }
    if (visit.status === 'closed') throw new HttpError(409, 'الكشف مقفول، مينفعش تتضاف عليه خدمات.');
    const service = q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', id(req.body.service_id, { field: 'الخدمة' }));
    if (!service) throw new HttpError(404, 'الخدمة غير موجودة.');
    const note = String(req.body.note || '').trim().slice(0, 300) || null;
    const added = tx(db, () => addServiceToVisit(db, {
      visit, service, providerId: visit.provider_id, userId: req.user.id, note,
    }));
    setFlash(db, req, `اتضافت ${service.name} — كود الخدمة ${added.serviceCode}${added.claimNo ? ` ومطالبة ${added.claimNo}` : ''}.`);
    res.redirect(303, `/visits/${vid}`);
  });

  // إقفال الكشف
  r.post('/visits/:id/close', requirePerm('visits', 'edit'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'إقفال الكشف متاح لحساب مقدم الخدمة.');
    const vid = id(req.params.id, { field: 'الكشف' });
    const visit = loadVisit(db, vid);
    if (!visit) throw new HttpError(404, 'الكشف غير موجود.');
    if (!providerScopeOf(req.user).includes(Number(visit.provider_id))) throw new HttpError(404, 'الكشف غير موجود.');
    q.run(db, "UPDATE visits SET status = 'closed', updated_at = ? WHERE id = ?", nowIso(), vid);
    audit(db, req.user.id, 'visit.closed', 'visit', vid, { visit_no: visit.visit_no });
    setFlash(db, req, `تم إقفال الكشف ${visit.visit_no}.`);
    res.redirect(303, `/visits/${vid}`);
  });

  // ===== باتش تقديم المطالبات =====
  r.get('/batches', requirePerm('visits', 'view'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'باتش المطالبات متاح لحساب مقدم الخدمة.');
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
    res.render('visits/batches', {
      title: 'باتش المطالبات', pending, batches, batchClaims, CLAIM_STATUS,
    });
  });

  r.post('/batches', requirePerm('visits', 'create'), (req, res) => {
    if (req.user.role !== 'provider') throw new HttpError(403, 'باتش المطالبات متاح لحساب مقدم الخدمة.');
    const scope = providerScopeOf(req.user);
    const raw = req.body.claim_ids;
    const claimIds = [...new Set((Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0))];
    if (!claimIds.length) throw new HttpError(400, 'اختار خدمة واحدة على الأقل للباتش.');
    const marks = claimIds.map(() => '?').join(',');
    const claims = q.all(db, `SELECT * FROM claims WHERE id IN (${marks}) AND provider_id IN (${scope.map(() => '?').join(',')})
                              AND batch_id IS NULL AND status IN ('received','calculated')
                              ORDER BY id ASC`, ...claimIds, ...scope);
    if (!claims.length) throw new HttpError(400, 'الخدمات المختارة مش متاحة للباتش (ممكن تكون اتقدّمت قبل كده).');
    const note = String(req.body.note || '').trim().slice(0, 300) || null;

    const created = tx(db, () => {
      const batchNo = nextBatchNo(db);
      const ins = q.run(db, `INSERT INTO claim_batches (batch_no, provider_id, note, created_by, created_at)
                             VALUES (?,?,?,?,?)`, batchNo, req.user.provider_id, note, req.user.id, nowIso());
      claims.forEach((claim, index) => {
        const position = index + 1;
        q.run(db, 'UPDATE claims SET batch_id = ?, batch_position = ?, invoice_no = ?, updated_at = ? WHERE id = ?',
          ins.lastId, position, invoiceNoFor(batchNo, position), nowIso(), claim.id);
      });
      audit(db, req.user.id, 'claims.batch_submitted', 'claim_batch', ins.lastId,
        { batch_no: batchNo, claims: claims.map((c) => c.claim_no) });
      notifyRole(db, 'claims', {
        title: `باتش مطالبات جديد ${batchNo}`,
        body: `${claims.length} خدمة اتقدّمت من ${q.get(db, 'SELECT name FROM providers WHERE id = ?', req.user.provider_id)?.name || 'مقدم خدمة'}.`,
        link: '/claims',
      });
      return { id: ins.lastId, batchNo, count: claims.length };
    });

    setFlash(db, req, `تم تقديم الباتش ${created.batchNo} — ${created.count} خدمة بأرقام إنفويس مرتبة.`);
    res.redirect(303, '/batches');
  });

  // ===== روابط الأكواد: كود الخدمة وكود الكشف =====
  r.get('/v/:code', (req, res) => {
    const visit = q.get(db, 'SELECT * FROM visits WHERE visit_no = ?', String(req.params.code || '').trim());
    if (!visit) throw new HttpError(404, 'كود الكشف غير موجود.');
    if (!canSeeVisit(req.user, visit)) throw new HttpError(404, 'كود الكشف غير موجود.');
    res.redirect(303, `/visits/${visit.id}`);
  });

  r.get('/s/:code', (req, res) => {
    const code = String(req.params.code || '').trim();
    const row = q.get(db, `SELECT ar.*, c.id AS claim_id FROM approval_requests ar
                           LEFT JOIN claims c ON c.approval_request_id = ar.id
                           WHERE ar.service_code = ? OR ar.request_no = ?`, code, code);
    if (!row) throw new HttpError(404, 'كود الخدمة غير موجود.');
    const visit = row.visit_id ? q.get(db, 'SELECT * FROM visits WHERE id = ?', row.visit_id) : null;
    if (visit && !canSeeVisit(req.user, visit)) throw new HttpError(404, 'كود الخدمة غير موجود.');
    const role = req.user.role;
    if (role === 'member') {
      if (Number(row.member_id) !== Number(req.user.id)) throw new HttpError(404, 'كود الخدمة غير موجود.');
      return res.redirect(303, `/member/requests/${row.id}`);
    }
    if (role === 'provider') {
      const scope = providerScopeOf(req.user);
      if (!scope.includes(Number(row.provider_id))) throw new HttpError(404, 'كود الخدمة غير موجود.');
      return res.redirect(303, `/portal/requests/${row.id}`);
    }
    if (role === 'claims' && row.claim_id) return res.redirect(303, `/claims/${row.claim_id}`);
    return res.redirect(303, `/approvals/${row.id}`);
  });

  return r;
}

// المشتركون المتاحون لمقدم الخدمة (نفس قواعد بوابة مقدم الخدمة)
function membersFor(db, provider) {
  if (provider.type === 'doctor') {
    return q.all(db, `SELECT DISTINCT u.id, u.full_name, u.employee_no
      FROM users u
      WHERE u.role = 'member' AND u.active = 1 AND (
        EXISTS (SELECT 1 FROM approval_requests ar WHERE ar.member_id = u.id AND ar.provider_id = ?)
        OR EXISTS (SELECT 1 FROM claims c WHERE c.member_id = u.id AND c.provider_id = ?)
        OR EXISTS (SELECT 1 FROM appointments a WHERE a.member_id = u.id AND a.provider_id = ?)
        OR EXISTS (SELECT 1 FROM visits v WHERE v.member_id = u.id AND v.provider_id = ?)
      ) ORDER BY u.full_name`, provider.id, provider.id, provider.id, provider.id);
  }
  return q.all(db, `SELECT id, full_name, employee_no FROM users
                    WHERE role = 'member' AND active = 1 ORDER BY full_name`);
}
