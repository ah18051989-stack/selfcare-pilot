import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { notify, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters } from '../lib/money.js';
import { providerScope, PROVIDER_TYPES } from '../lib/pricing.js';
import {
  PREAUTH_KIND, PREAUTH_STATUS, authState, authStateLabel, servicesOf, todayIso,
} from '../lib/preauth.js';
import { text, id, oneOf, HttpError } from '../lib/validate.js';

const monthsBetween = (from, to) => {
  const a = new Date(from + 'T00:00:00Z');
  const b = new Date(to + 'T00:00:00Z');
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) + 1;
};

export default function preAuthRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requirePerm('preauth', 'view'));

  const canIssue = (user) => ['approvals', 'admin'].includes(user.role);

  // ===== القائمة =====
  r.get('/', (req, res) => {
    const user = req.user;
    const filters = [];
    const params = [];
    if (user.role === 'member') {
      filters.push('pa.member_id = ?');
      params.push(user.id);
    } else if (user.role === 'provider') {
      const scope = providerScope(db, user.provider_id);
      const m = scope.map(() => '?').join(',');
      filters.push(`(pa.provider_id IS NULL OR pa.provider_id IN (${m}))`);
      params.push(...scope);
    }
    const status = ['active', 'canceled'].includes(String(req.query.status)) ? String(req.query.status) : '';
    if (status) { filters.push('pa.status = ?'); params.push(status); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    const rows = q.all(db, `SELECT pa.*, u.full_name AS member_name, u.employee_no,
                                   p.name AS provider_name, cb.full_name AS created_by_name
                            FROM pre_authorizations pa
                            JOIN users u ON u.id = pa.member_id
                            LEFT JOIN providers p ON p.id = pa.provider_id
                            LEFT JOIN users cb ON cb.id = pa.created_by
                            ${where}
                            ORDER BY CASE pa.status WHEN 'active' THEN 0 ELSE 1 END, pa.valid_to DESC, pa.id DESC
                            LIMIT 200`, ...params);
    const withServices = rows.map((row) => ({
      row,
      state: authState(row),
      services: servicesOf(db, row.id),
    }));
    const counts = q.get(db, `SELECT
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled,
        COUNT(*) AS total
      FROM pre_authorizations`);
    const members = canIssue(user)
      ? q.all(db, `SELECT id, full_name, employee_no FROM users WHERE role = 'member' AND active = 1 ORDER BY full_name`)
      : [];
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    const providers = q.all(db, 'SELECT * FROM providers WHERE active = 1 ORDER BY name');
    res.render('preauth/index', {
      title: 'الموافقات المسبقة',
      rows: withServices, counts: counts || {}, status,
      members, services, providers,
      PREAUTH_KIND, PREAUTH_STATUS, authStateLabel,
      canIssue: canIssue(user),
      today: todayIso(),
      tabLinks: {
        requests: user.role === 'member' ? '/member' : user.role === 'provider' ? '/portal/requests' : '/approvals',
        preauth: '/preauth',
      },
      activeTab: 'preauth',
    });
  });

  // ===== إصدار موافقة مسبقة =====
  r.post('/', requirePerm('preauth', 'create'), (req, res) => {
    if (!canIssue(req.user)) throw new HttpError(403, 'إصدار الموافقات المسبقة من صلاحيات قسم الموافقات أو المسؤول.');
    const memberId = id(req.body.member_id, { field: 'المشترك' });
    const member = q.get(db, `SELECT * FROM users WHERE id = ? AND role = 'member'`, memberId);
    if (!member) throw new HttpError(404, 'المشترك غير موجود.');

    const rawServices = req.body.service_ids;
    const serviceIds = (Array.isArray(rawServices) ? rawServices : [rawServices])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!serviceIds.length) throw new HttpError(400, 'اختار خدمة واحدة على الأقل.');
    const services = serviceIds.map((sid) => q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', sid));
    if (services.some((s) => !s)) throw new HttpError(400, 'فيه خدمة غير متاحة في الاختيار.');

    const providerRaw = String(req.body.provider_id || '').trim();
    let providerId = null;
    if (providerRaw) {
      providerId = id(providerRaw, { field: 'مقدم الخدمة' });
      const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
      if (!provider) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    }

    const kind = oneOf(req.body.kind, Object.keys(PREAUTH_KIND), { field: 'نوع الموافقة' });
    const validFrom = text(req.body.valid_from, { field: 'من تاريخ', max: 10 });
    const validTo = text(req.body.valid_to, { field: 'إلى تاريخ', max: 10 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(validTo)) {
      throw new HttpError(400, 'تواريخ الموافقة غير صحيحة.');
    }
    if (validTo < validFrom) throw new HttpError(400, 'تاريخ النهاية لازم يكون بعد البداية.');
    const reason = text(req.body.reason, { field: 'السبب/التشخيص', max: 500, min: 5 });
    const notes = String(req.body.notes || '').trim().slice(0, 500) || null;

    let quantityLimit;
    let monthlyCount = null;
    const months = monthsBetween(validFrom, validTo);
    if (kind === 'chronic') {
      const monthly = Number(req.body.monthly_count || 0);
      if (!Number.isInteger(monthly) || monthly <= 0 || monthly > 31) {
        throw new HttpError(400, 'عدد الصرف في الشهر لازم رقم من 1 إلى 31.');
      }
      monthlyCount = monthly;
      quantityLimit = months * monthly;
    } else {
      const qty = Number(req.body.quantity_limit || 1);
      if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
        throw new HttpError(400, 'عدد المرات لازم رقم من 1 إلى 999.');
      }
      quantityLimit = qty;
    }

    const capRaw = String(req.body.amount_cap || '').trim();
    const cap = capRaw ? parseAmountToPiasters(capRaw) : null;
    if (capRaw && !cap) throw new HttpError(400, 'السقف المالي غير صحيح (سيبه فاضي لو مفيش سقف).');

    const created = tx(db, () => {
      const ins = q.run(db, `INSERT INTO pre_authorizations
        (auth_no, member_id, provider_id, kind, status, valid_from, valid_to, quantity_limit, quantity_used,
         monthly_count, amount_cap_piasters, amount_used_piasters, reason, notes, created_by, created_at, updated_at)
        VALUES (?,?,?,?, 'active', ?,?,?,0,?,?,0,?,?,?,?,?)`,
      'TMP-' + Date.now(), memberId, providerId, kind, validFrom, validTo, quantityLimit,
      monthlyCount, cap, reason, notes, req.user.id, nowIso(), nowIso());
      const authNo = `PA-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE pre_authorizations SET auth_no = ? WHERE id = ?', authNo, ins.lastId);
      for (const s of services) {
        q.run(db, 'INSERT INTO pre_authorization_services (auth_id, service_id) VALUES (?,?)', ins.lastId, s.id);
      }
      audit(db, req.user.id, 'preauth.issued', 'pre_authorization', ins.lastId,
        { auth_no: authNo, memberId, services: services.map((s) => s.code), kind, validFrom, validTo, quantityLimit, cap });

      notify(db, memberId, {
        title: `موافقة مسبقة جديدة ${authNo}`,
        body: `${PREAUTH_KIND[kind]}: ${services.map((s) => s.name).join('، ')} — سارية من ${validFrom} إلى ${validTo} بعدد ${quantityLimit} مرة.`,
        link: '/preauth',
      });
      if (providerId) {
        notifyProvider(db, providerId, {
          title: `موافقة مسبقة ${authNo} للمشترك ${member.full_name}`,
          body: `${services.map((s) => s.name).join('، ')} — سارية من ${validFrom} إلى ${validTo}. تقدر تستخدمها وقت تسجيل الطلب.`,
          link: '/preauth',
        });
      }
      return { id: ins.lastId, authNo };
    });

    setFlash(db, req, `تم إصدار الموافقة المسبقة ${created.authNo}.`);
    res.redirect(303, `/preauth/${created.id}`);
  });

  // ===== تفاصيل =====
  r.get('/:id', (req, res) => {
    const aid = id(req.params.id, { field: 'الموافقة' });
    const row = q.get(db, `SELECT pa.*, u.full_name AS member_name, u.employee_no, u.email AS member_email,
                                  p.name AS provider_name, cb.full_name AS created_by_name, cn.full_name AS canceled_by_name
                           FROM pre_authorizations pa
                           JOIN users u ON u.id = pa.member_id
                           LEFT JOIN providers p ON p.id = pa.provider_id
                           LEFT JOIN users cb ON cb.id = pa.created_by
                           LEFT JOIN users cn ON cn.id = pa.canceled_by
                           WHERE pa.id = ?`, aid);
    if (!row) throw new HttpError(404, 'الموافقة المسبقة غير موجودة.');
    const user = req.user;
    if (user.role === 'member' && Number(row.member_id) !== Number(user.id)) {
      throw new HttpError(404, 'الموافقة المسبقة غير موجودة.');
    }
    if (user.role === 'provider') {
      const scope = providerScope(db, user.provider_id);
      if (row.provider_id && !scope.includes(Number(row.provider_id))) {
        throw new HttpError(404, 'الموافقة المسبقة غير موجودة.');
      }
    }
    const services = servicesOf(db, aid);
    const usage = q.all(db, `SELECT ar.*, s.name AS service_name, p.name AS provider_name
                             FROM approval_requests ar
                             JOIN services s ON s.id = ar.service_id
                             JOIN providers p ON p.id = ar.provider_id
                             WHERE ar.pre_auth_id = ?
                             ORDER BY ar.created_at DESC, ar.id DESC`, aid);
    res.render('preauth/detail', {
      title: row.auth_no,
      auth: row, services, usage,
      state: authState(row),
      PREAUTH_KIND, PREAUTH_STATUS, authStateLabel,
      canIssue: canIssue(user),
      today: todayIso(),
    });
  });

  // ===== إلغاء =====
  r.post('/:id/cancel', requirePerm('preauth', 'edit'), (req, res) => {
    if (!canIssue(req.user)) throw new HttpError(403, 'إلغاء الموافقات المسبقة من صلاحيات قسم الموافقات أو المسؤول.');
    const aid = id(req.params.id, { field: 'الموافقة' });
    const auth = q.get(db, 'SELECT * FROM pre_authorizations WHERE id = ?', aid);
    if (!auth) throw new HttpError(404, 'الموافقة المسبقة غير موجودة.');
    if (auth.status === 'canceled') throw new HttpError(409, 'الموافقة ملغية بالفعل.');
    const reason = text(req.body.cancel_reason, { field: 'سبب الإلغاء', max: 400, min: 3 });
    q.run(db, `UPDATE pre_authorizations SET status = 'canceled', canceled_by = ?, canceled_at = ?, cancel_reason = ?, updated_at = ?
               WHERE id = ?`, req.user.id, nowIso(), reason, nowIso(), aid);
    audit(db, req.user.id, 'preauth.canceled', 'pre_authorization', aid, { reason });
    notify(db, auth.member_id, {
      title: `تم إلغاء الموافقة المسبقة ${auth.auth_no}`,
      body: reason,
      link: '/preauth',
    });
    if (auth.provider_id) {
      notifyProvider(db, auth.provider_id, {
        title: `تم إلغاء الموافقة المسبقة ${auth.auth_no}`,
        body: reason,
        link: '/preauth',
      });
    }
    setFlash(db, req, `تم إلغاء الموافقة ${auth.auth_no}.`);
    res.redirect(303, `/preauth/${aid}`);
  });

  // ===== تعديل =====
  r.post('/:id/update', requirePerm('preauth', 'edit'), (req, res) => {
    if (!canIssue(req.user)) throw new HttpError(403, 'تعديل الموافقات المسبقة من صلاحيات قسم الموافقات أو المسؤول.');
    const aid = id(req.params.id, { field: 'الموافقة' });
    const auth = q.get(db, 'SELECT * FROM pre_authorizations WHERE id = ?', aid);
    if (!auth) throw new HttpError(404, 'الموافقة المسبقة غير موجودة.');
    if (auth.status === 'canceled') throw new HttpError(409, 'الموافقة ملغية، مينفعش تتعدل.');

    const validTo = text(req.body.valid_to, { field: 'إلى تاريخ', max: 10 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validTo)) throw new HttpError(400, 'تاريخ النهاية غير صحيح.');
    if (validTo < auth.valid_from) throw new HttpError(400, 'تاريخ النهاية لازم يكون بعد البداية.');

    let quantityLimit = Number(req.body.quantity_limit || auth.quantity_limit);
    if (!Number.isInteger(quantityLimit) || quantityLimit <= 0 || quantityLimit > 999) {
      throw new HttpError(400, 'عدد المرات لازم رقم من 1 إلى 999.');
    }
    if (quantityLimit < Number(auth.quantity_used)) {
      throw new HttpError(400, `الموافقة استُخدمت ${auth.quantity_used} مرة، فمينفعش العدد يقل عن كده.`);
    }
    const capRaw = String(req.body.amount_cap || '').trim();
    const cap = capRaw ? parseAmountToPiasters(capRaw) : null;
    if (capRaw && !cap) throw new HttpError(400, 'السقف المالي غير صحيح.');
    if (cap !== null && cap < Number(auth.amount_used_piasters)) {
      throw new HttpError(400, 'السقف المالي أقل من المستهلك بالفعل.');
    }
    const reason = text(req.body.reason, { field: 'السبب/التشخيص', max: 500, min: 5 });
    const notes = String(req.body.notes || '').trim().slice(0, 500) || null;

    q.run(db, `UPDATE pre_authorizations SET valid_to = ?, quantity_limit = ?, amount_cap_piasters = ?, reason = ?, notes = ?, updated_at = ?
               WHERE id = ?`, validTo, quantityLimit, cap, reason, notes, nowIso(), aid);
    audit(db, req.user.id, 'preauth.updated', 'pre_authorization', aid, { validTo, quantityLimit, cap });
    setFlash(db, req, `تم تحديث الموافقة ${auth.auth_no}.`);
    res.redirect(303, `/preauth/${aid}`);
  });

  return r;
}
