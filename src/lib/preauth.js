import crypto from 'node:crypto';
import { q } from '../db/index.js';
import { nowIso } from './dates.js';

export const PREAUTH_KIND = {
  standard: 'موافقة مسبقة',
  chronic: 'موافقة مزمنة متكررة',
};

export const PREAUTH_STATUS = {
  active: 'سارية',
  canceled: 'ملغية',
};

export const todayIso = () => new Date().toISOString().slice(0, 10);

export const servicesOf = (db, authId) => q.all(db, `SELECT s.* FROM pre_authorization_services ps
  JOIN services s ON s.id = ps.service_id WHERE ps.auth_id = ? ORDER BY s.category, s.name`, authId);

// حالة الموافقة دلوقتي: سارية / منتهية / مستهلكة / ملغية
export function authState(auth) {
  if (!auth) return 'missing';
  if (auth.status === 'canceled') return 'canceled';
  const today = todayIso();
  if (today < auth.valid_from) return 'not_started';
  if (today > auth.valid_to) return 'expired';
  if (Number(auth.quantity_used) >= Number(auth.quantity_limit)) return 'exhausted';
  return 'active';
}

export const authStateLabel = (state) => ({
  active: 'سارية',
  expired: 'منتهية',
  exhausted: 'مستهلكة',
  canceled: 'ملغية',
  not_started: 'لسه ما بدأتش',
  missing: 'غير موجودة',
}[state] || state);

// الموافقة السارية اللي تغطي الخدمة دي للمشترك ده (لو مفيش مقدم خدمة محدد، أي مقدم)
export function findApplicable(db, { memberId, serviceId, providerId, amountPiasters = 0 }) {
  const rows = q.all(db, `SELECT pa.* FROM pre_authorizations pa
    JOIN pre_authorization_services ps ON ps.auth_id = pa.id
    WHERE pa.member_id = ? AND ps.service_id = ? AND pa.status = 'active'
    ORDER BY pa.valid_to ASC, pa.id ASC`, memberId, serviceId);
  for (const auth of rows) {
    if (authState(auth) !== 'active') continue;
    if (auth.provider_id && Number(auth.provider_id) !== Number(providerId)) continue;
    if (auth.amount_cap_piasters !== null && amountPiasters > 0
      && Number(auth.amount_used_piasters) + Number(amountPiasters) > Number(auth.amount_cap_piasters)) continue;
    return auth;
  }
  return null;
}

export function consumeAuth(db, auth, amountPiasters = 0, count = 1) {
  q.run(db, `UPDATE pre_authorizations
             SET quantity_used = quantity_used + ?,
                 amount_used_piasters = amount_used_piasters + ?,
                 updated_at = ?
             WHERE id = ?`, Math.max(1, Number(count) || 1), Number(amountPiasters) || 0, nowIso(), auth.id);
}

// إنشاء مطالبة مرتبطة بطلب موافقة (مستخدمة في الموافقة اليدوية والموافقة المسبقة والتلقائية)
export function createClaimForRequest(db, { requestId, memberId, providerId, serviceId, unitPrice, userId = null }) {
  const now = nowIso();
  const ins = q.run(db, `INSERT INTO claims
    (claim_no, approval_request_id, member_id, provider_id, service_id, unit_price_piasters, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?, 'received', ?, ?)`,
  'TMP-' + crypto.randomUUID(), requestId, memberId, providerId, serviceId, unitPrice, now, now);
  const claimNo = `CLM-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
  q.run(db, 'UPDATE claims SET claim_no = ? WHERE id = ?', claimNo, ins.lastId);
  return { id: ins.lastId, claimNo };
}

// خريطة الموافقات السارية: { memberId: { serviceId: authNo } } أو { serviceId: authNo }
export function activeAuthMatrix(db, { memberIds = null, providerId = null } = {}) {
  const rows = q.all(db, `SELECT pa.id, pa.auth_no, pa.member_id, ps.service_id, pa.valid_from, pa.valid_to,
                                 pa.quantity_limit, pa.quantity_used, pa.status, pa.provider_id, pa.amount_cap_piasters,
                                 pa.amount_used_piasters, pa.kind, pa.monthly_count, pa.reason, pa.notes,
                                 pa.created_by, pa.created_at
                          FROM pre_authorizations pa
                          JOIN pre_authorization_services ps ON ps.auth_id = pa.id
                          WHERE pa.status = 'active'`);
  const matrix = {};
  for (const row of rows) {
    if (authState(row) !== 'active') continue;
    if (providerId && row.provider_id && Number(row.provider_id) !== Number(providerId)) continue;
    if (memberIds && !memberIds.map(Number).includes(Number(row.member_id))) continue;
    const m = String(row.member_id);
    matrix[m] = matrix[m] || {};
    if (!matrix[m][String(row.service_id)]) matrix[m][String(row.service_id)] = row.auth_no;
  }
  return matrix;
}
