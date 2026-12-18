import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { notify, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters } from '../lib/money.js';
import { providerScope } from '../lib/pricing.js';
import {
  PREAUTH_KIND, PREAUTH_STATUS, authState, authStateLabel, servicesOf, todayIso,
} from '../lib/preauth.js';
import { text, id, oneOf, HttpError } from '../lib/validate.js';
import { resolveDiagnosisCode, getIcd10 } from '../db/icd10.js';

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

  // ===== List =====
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
      title: 'Pre-Approvals',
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

  // ===== Issue a pre-approval =====
  r.post('/', requirePerm('preauth', 'create'), (req, res) => {
    if (!canIssue(req.user)) throw new HttpError(403, 'Issuing pre-approvals requires the Approvals or administrator permission.');
    const memberId = id(req.body.member_id, { field: 'member' });
    const member = q.get(db, `SELECT * FROM users WHERE id = ? AND role = 'member'`, memberId);
    if (!member) throw new HttpError(404, 'Member not found.');

    const rawServices = req.body.service_ids;
    const serviceIds = (Array.isArray(rawServices) ? rawServices : [rawServices])
      .flatMap((v) => String(v == null ? '' : v).split(','))
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!serviceIds.length) throw new HttpError(400, 'Select at least one service.');
    const services = serviceIds.map((sid) => q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', sid));
    if (services.some((s) => !s)) throw new HttpError(400, 'A selected service is not available.');

    const providerRaw = String(req.body.provider_id || '').trim();
    let providerId = null;
    if (providerRaw) {
      providerId = id(providerRaw, { field: 'provider' });
      const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
      if (!provider) throw new HttpError(404, 'Provider not found.');
    }

    const kind = oneOf(req.body.kind, Object.keys(PREAUTH_KIND), { field: 'approval type' });
    const validFrom = text(req.body.valid_from, { field: 'valid from', max: 10 });
    const validTo = text(req.body.valid_to, { field: 'valid to', max: 10 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(validTo)) {
      throw new HttpError(400, 'The approval dates are not valid.');
    }
    if (validTo < validFrom) throw new HttpError(400, 'The end date must be after the start date.');
    const reason = text(req.body.reason, { field: 'reason/diagnosis', max: 500, min: 5 });
    const diagnosisCode = resolveDiagnosisCode(db, req.body.diagnosis_code, { required: true });
    const notes = [String(req.body.notes || '').trim(), String(req.body.diagnosis_extra || '').trim()]
      .filter(Boolean).join(' — ').slice(0, 500) || null;

    let quantityLimit;
    let monthlyCount = null;
    const months = monthsBetween(validFrom, validTo);
    if (kind === 'chronic') {
      const monthly = Number(req.body.monthly_count || 0);
      if (!Number.isInteger(monthly) || monthly <= 0 || monthly > 31) {
        throw new HttpError(400, 'Dispenses per month must be a number from 1 to 31.');
      }
      monthlyCount = monthly;
      quantityLimit = months * monthly;
    } else {
      const qty = Number(req.body.quantity_limit || 1);
      if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
        throw new HttpError(400, 'The number of uses must be a number from 1 to 999.');
      }
      quantityLimit = qty;
    }

    const capRaw = String(req.body.amount_cap || '').trim();
    const cap = capRaw ? parseAmountToPiasters(capRaw) : null;
    if (capRaw && !cap) throw new HttpError(400, 'The financial cap is not valid (leave it empty if there is no cap).');

    const created = tx(db, () => {
      const ins = q.run(db, `INSERT INTO pre_authorizations
        (auth_no, member_id, provider_id, kind, status, valid_from, valid_to, quantity_limit, quantity_used,
         monthly_count, amount_cap_piasters, amount_used_piasters, reason, diagnosis_code, notes, created_by, created_at, updated_at)
        VALUES (?,?,?,?, 'active', ?,?,?,0,?,?,0,?,?,?,?,?,?)`,
      'TMP-' + Date.now(), memberId, providerId, kind, validFrom, validTo, quantityLimit,
      monthlyCount, cap, reason, diagnosisCode, notes, req.user.id, nowIso(), nowIso());
      const authNo = `PA-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE pre_authorizations SET auth_no = ? WHERE id = ?', authNo, ins.lastId);
      for (const s of services) {
        q.run(db, 'INSERT INTO pre_authorization_services (auth_id, service_id) VALUES (?,?)', ins.lastId, s.id);
      }
      audit(db, req.user.id, 'preauth.issued', 'pre_authorization', ins.lastId,
        { auth_no: authNo, memberId, services: services.map((s) => s.code), kind, validFrom, validTo, quantityLimit, cap });

      notify(db, memberId, {
        title: `New pre-approval ${authNo}`,
        body: `${PREAUTH_KIND[kind]}: ${services.map((s) => s.name).join(', ')} — valid from ${validFrom} to ${validTo}, ${quantityLimit} use(s).`,
        link: '/preauth',
      });
      if (providerId) {
        notifyProvider(db, providerId, {
          title: `Pre-approval ${authNo} for member ${member.full_name}`,
          body: `${services.map((s) => s.name).join(', ')} — valid from ${validFrom} to ${validTo}. You can use it when submitting a request.`,
          link: '/preauth',
        });
      }
      return { id: ins.lastId, authNo };
    });

    setFlash(db, req, msgFor(req)('Pre-approval {no} issued.', { no: created.authNo }));
    res.redirect(303, `/preauth/${created.id}`);
  });

  // ===== Details =====
  r.get('/:id', (req, res) => {
    const aid = id(req.params.id, { field: 'approval' });
    const row = q.get(db, `SELECT pa.*, u.full_name AS member_name, u.employee_no, u.email AS member_email,
                                  p.name AS provider_name, cb.full_name AS created_by_name, cn.full_name AS canceled_by_name
                           FROM pre_authorizations pa
                           JOIN users u ON u.id = pa.member_id
                           LEFT JOIN providers p ON p.id = pa.provider_id
                           LEFT JOIN users cb ON cb.id = pa.created_by
                           LEFT JOIN users cn ON cn.id = pa.canceled_by
                           WHERE pa.id = ?`, aid);
    if (!row) throw new HttpError(404, 'Pre-approval not found.');
    const user = req.user;
    if (user.role === 'member' && Number(row.member_id) !== Number(user.id)) {
      throw new HttpError(404, 'Pre-approval not found.');
    }
    if (user.role === 'provider') {
      const scope = providerScope(db, user.provider_id);
      if (row.provider_id && !scope.includes(Number(row.provider_id))) {
        throw new HttpError(404, 'Pre-approval not found.');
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
      diagnosisItem: row.diagnosis_code ? getIcd10(db, row.diagnosis_code) : null,
      title: row.auth_no,
      auth: row, services, usage,
      state: authState(row),
      PREAUTH_KIND, PREAUTH_STATUS, authStateLabel,
      canIssue: canIssue(user),
      today: todayIso(),
    });
  });

  // ===== Cancel =====
  r.get('/:id/print', (req, res) => {
    const aid = id(req.params.id, { field: 'approval' });
    const row = q.get(db, `SELECT pa.*, u.full_name AS member_name, u.employee_no, u.email AS member_email,
                                  p.name AS provider_name, cb.full_name AS created_by_name
                           FROM pre_authorizations pa
                           JOIN users u ON u.id = pa.member_id
                           LEFT JOIN providers p ON p.id = pa.provider_id
                           LEFT JOIN users cb ON cb.id = pa.created_by
                           WHERE pa.id = ?`, aid);
    if (!row) throw new HttpError(404, 'Pre-approval not found.');
    if (req.user.role === 'member' && Number(row.member_id) !== Number(req.user.id)) {
      throw new HttpError(404, 'Pre-approval not found.');
    }
    if (req.user.role === 'provider') {
      const scope = providerScope(db, req.user.provider_id);
      if (row.provider_id && !scope.includes(Number(row.provider_id))) {
        throw new HttpError(404, 'Pre-approval not found.');
      }
    }
    res.render('preauth/print', {
      title: row.auth_no,
      auth: row,
      services: servicesOf(db, aid),
      usage: q.all(db, `SELECT ar.*, s.name AS service_name FROM approval_requests ar
                        JOIN services s ON s.id = ar.service_id WHERE ar.pre_auth_id = ?
                        ORDER BY ar.created_at DESC, ar.id DESC`, aid),
      state: authState(row),
      PREAUTH_KIND, authStateLabel,
      diagnosisItem: row.diagnosis_code ? getIcd10(db, row.diagnosis_code) : null,
      printedAt: nowIso(),
    });
  });

  r.post('/:id/cancel', requirePerm('preauth', 'edit'), (req, res) => {
    if (!canIssue(req.user)) throw new HttpError(403, 'Cancelling pre-approvals requires the Approvals or administrator permission.');
    const aid = id(req.params.id, { field: 'approval' });
    const auth = q.get(db, 'SELECT * FROM pre_authorizations WHERE id = ?', aid);
    if (!auth) throw new HttpError(404, 'Pre-approval not found.');
    if (auth.status === 'canceled') throw new HttpError(409, 'The approval is already cancelled.');
    const reason = text(req.body.cancel_reason, { field: 'cancellation reason', max: 400, min: 3 });
    q.run(db, `UPDATE pre_authorizations SET status = 'canceled', canceled_by = ?, canceled_at = ?, cancel_reason = ?, updated_at = ?
               WHERE id = ?`, req.user.id, nowIso(), reason, nowIso(), aid);
    audit(db, req.user.id, 'preauth.canceled', 'pre_authorization', aid, { reason });
    notify(db, auth.member_id, {
      title: `Pre-approval ${auth.auth_no} cancelled`,
      body: reason,
      link: '/preauth',
    });
    if (auth.provider_id) {
      notifyProvider(db, auth.provider_id, {
        title: `Pre-approval ${auth.auth_no} cancelled`,
        body: reason,
        link: '/preauth',
      });
    }
    setFlash(db, req, msgFor(req)('Approval {no} cancelled.', { no: auth.auth_no }));
    res.redirect(303, `/preauth/${aid}`);
  });

  // ===== Edit =====
  r.post('/:id/update', requirePerm('preauth', 'edit'), (req, res) => {
    if (!canIssue(req.user)) throw new HttpError(403, 'Editing pre-approvals requires the Approvals or administrator permission.');
    const aid = id(req.params.id, { field: 'approval' });
    const auth = q.get(db, 'SELECT * FROM pre_authorizations WHERE id = ?', aid);
    if (!auth) throw new HttpError(404, 'Pre-approval not found.');
    if (auth.status === 'canceled') throw new HttpError(409, 'The approval is cancelled and cannot be edited.');

    const validTo = text(req.body.valid_to, { field: 'valid to', max: 10 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validTo)) throw new HttpError(400, 'The end date is not valid.');
    if (validTo < auth.valid_from) throw new HttpError(400, 'The end date must be after the start date.');

    let quantityLimit = Number(req.body.quantity_limit || auth.quantity_limit);
    if (!Number.isInteger(quantityLimit) || quantityLimit <= 0 || quantityLimit > 999) {
      throw new HttpError(400, 'The number of uses must be a number from 1 to 999.');
    }
    if (quantityLimit < Number(auth.quantity_used)) {
      throw new HttpError(400, msgFor(req)('The approval has been used {count} time(s), so the quantity cannot be lower than that.', { count: auth.quantity_used }));
    }
    const capRaw = String(req.body.amount_cap || '').trim();
    const cap = capRaw ? parseAmountToPiasters(capRaw) : null;
    if (capRaw && !cap) throw new HttpError(400, 'The financial cap is not valid.');
    if (cap !== null && cap < Number(auth.amount_used_piasters)) {
      throw new HttpError(400, 'The financial cap is below what has already been consumed.');
    }
    const reason = text(req.body.reason, { field: 'reason/diagnosis', max: 500, min: 5 });
    const notes = String(req.body.notes || '').trim().slice(0, 500) || null;

    q.run(db, `UPDATE pre_authorizations SET valid_to = ?, quantity_limit = ?, amount_cap_piasters = ?, reason = ?, notes = ?, updated_at = ?
               WHERE id = ?`, validTo, quantityLimit, cap, reason, notes, nowIso(), aid);
    audit(db, req.user.id, 'preauth.updated', 'pre_authorization', aid, { validTo, quantityLimit, cap });
    setFlash(db, req, msgFor(req)('Approval {no} updated.', { no: auth.auth_no }));
    res.redirect(303, `/preauth/${aid}`);
  });

  return r;
}
