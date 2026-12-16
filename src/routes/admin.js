import express from 'express';
import { q, tx } from '../db/index.js';
import { requireRole, setFlash, hashPassword, ROLES, ROLE_LABEL } from '../lib/auth.js';
import { audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, parsePercentToBps } from '../lib/money.js';
import { PROVIDER_TYPES, PARENT_TYPES, priceListFor } from '../lib/pricing.js';
import { text, id, oneOf, email as emailV, password as passwordV, HttpError } from '../lib/validate.js';

const PROVIDER_ORDER = `CASE type WHEN 'hospital' THEN 0 WHEN 'clinic' THEN 1 WHEN 'scan' THEN 2
  WHEN 'lab' THEN 3 WHEN 'pharmacy' THEN 4 ELSE 5 END`;

export default function adminRoutes(db) {
  const r = express.Router();
  r.use(requireRole('admin'));

  // ===== نظرة عامة =====
  r.get('/', (req, res) => {
    const stats = q.get(db, `SELECT
        (SELECT COUNT(*) FROM users WHERE active = 1) AS users,
        (SELECT COUNT(*) FROM users WHERE role = 'provider' AND active = 1) AS provider_users,
        (SELECT COUNT(*) FROM providers WHERE active = 1) AS providers,
        (SELECT COUNT(*) FROM providers WHERE type = 'doctor' AND active = 1) AS doctors,
        (SELECT COUNT(*) FROM services WHERE active = 1) AS services,
        (SELECT COUNT(*) FROM price_list_items WHERE active = 1) AS prices,
        (SELECT COUNT(*) FROM approval_requests) AS requests,
        (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open_requests,
        (SELECT COUNT(*) FROM claims) AS claims,
        (SELECT COUNT(*) FROM claims WHERE status IN ('received','calculated','partially_paid')) AS open_claims,
        (SELECT COALESCE(SUM(net_payable_piasters), 0) FROM claims WHERE status IN ('paid','partially_paid')) AS billed,
        (SELECT COALESCE(SUM(paid_piasters), 0) FROM claims) AS paid_out`);
    const recentEvents = q.all(db, `SELECT a.*, u.full_name AS actor_name FROM audit_events a
                                    LEFT JOIN users u ON u.id = a.actor_id
                                    ORDER BY a.id DESC LIMIT 8`);
    const recentRequests = q.all(db, `SELECT ar.*, s.name AS service_name, p.name AS provider_name, m.full_name AS member_name
                                      FROM approval_requests ar
                                      JOIN services s ON s.id = ar.service_id
                                      JOIN providers p ON p.id = ar.provider_id
                                      JOIN users m ON m.id = ar.member_id
                                      ORDER BY ar.created_at DESC LIMIT 6`);
    const network = q.all(db, `SELECT p.*, (SELECT COUNT(*) FROM users u WHERE u.provider_id = p.id) AS accounts,
                                     (SELECT COUNT(*) FROM price_list_items pl WHERE pl.provider_id = p.id) AS prices
                              FROM providers p ORDER BY p.active DESC, ${PROVIDER_ORDER}, p.name`);
    res.render('admin/overview', {
      title: 'لوحة المسؤول',
      stats: stats || {}, recentEvents, recentRequests, network,
      PROVIDER_TYPES, ROLE_LABEL,
    });
  });

  // ===== المستخدمون =====
  r.get('/users', (req, res) => {
    const users = q.all(db, `SELECT u.*, p.name AS provider_name, p.type AS provider_type
                             FROM users u LEFT JOIN providers p ON p.id = u.provider_id
                             ORDER BY CASE u.role WHEN 'admin' THEN 0 WHEN 'approvals' THEN 1 WHEN 'claims' THEN 2
                                      WHEN 'provider' THEN 3 ELSE 4 END, u.id`);
    const providers = q.all(db, `SELECT * FROM providers WHERE active = 1 ORDER BY ${PROVIDER_ORDER}, name`);
    res.render('admin/users', { title: 'المستخدمون والصلاحيات', users, providers, ROLES, ROLE_LABEL, PROVIDER_TYPES });
  });

  r.post('/users', async (req, res) => {
    const fullName = text(req.body.full_name, { field: 'الاسم', max: 120, min: 3 });
    const mail = emailV(req.body.email);
    const role = oneOf(req.body.role, ROLES, { field: 'الدور' });
    const pass = passwordV(req.body.password);
    const employeeNo = String(req.body.employee_no || '').trim().slice(0, 30) || null;
    let providerId = null;
    if (role === 'provider') {
      providerId = id(req.body.provider_id, { field: 'مقدم الخدمة' });
      const provider = q.get(db, 'SELECT id FROM providers WHERE id = ?', providerId);
      if (!provider) throw new HttpError(400, 'مقدم الخدمة المختار غير موجود.');
    }
    if (q.get(db, 'SELECT id FROM users WHERE email = ?', mail)) {
      throw new HttpError(409, 'البريد الإلكتروني مستخدم بالفعل.');
    }
    const hash = await hashPassword(pass);
    const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, provider_id, created_at)
                           VALUES (?,?,?,?,?,?,?)`, mail, hash, fullName, role, employeeNo, providerId, nowIso());
    audit(db, req.user.id, 'user.created', 'user', ins.lastId, { email: mail, role, providerId });
    setFlash(db, req, `تم إنشاء المستخدم ${fullName} بدور ${ROLE_LABEL[role]}.`);
    res.redirect(303, role === 'provider' ? '/admin/providers' : '/admin/users');
  });

  r.post('/users/:id/toggle', (req, res) => {
    const uid = id(req.params.id, { field: 'المستخدم' });
    if (uid === req.user.id) throw new HttpError(400, 'مش ممكن توقف حسابك انت.');
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'المستخدم غير موجود.');
    q.run(db, 'UPDATE users SET active = ? WHERE id = ?', u.active ? 0 : 1, uid);
    audit(db, req.user.id, u.active ? 'user.disabled' : 'user.enabled', 'user', uid, null);
    setFlash(db, req, `تم ${u.active ? 'إيقاف' : 'تشغيل'} حساب ${u.full_name}.`);
    res.redirect(303, '/admin/users');
  });

  r.post('/users/:id/password', async (req, res) => {
    const uid = id(req.params.id, { field: 'المستخدم' });
    const pass = passwordV(req.body.password);
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'المستخدم غير موجود.');
    const hash = await hashPassword(pass);
    q.run(db, 'UPDATE users SET password_hash = ? WHERE id = ?', hash, uid);
    q.run(db, 'DELETE FROM sessions WHERE user_id = ?', uid);
    audit(db, req.user.id, 'user.password_changed', 'user', uid, null);
    setFlash(db, req, `تم تغيير كلمة مرور ${u.full_name} وإنهاء جلساته.`);
    res.redirect(303, '/admin/users');
  });

  // ===== الشبكة الطبية =====
  r.get('/providers', (req, res) => {
    const providers = q.all(db, `SELECT p.*, parent.name AS parent_name,
        (SELECT COUNT(*) FROM users u WHERE u.provider_id = p.id) AS accounts,
        (SELECT COUNT(*) FROM price_list_items pl WHERE pl.provider_id = p.id AND pl.active = 1) AS prices,
        (SELECT COUNT(*) FROM approval_requests ar WHERE ar.provider_id = p.id) AS requests,
        (SELECT COUNT(*) FROM claims c WHERE c.provider_id = p.id) AS claims
      FROM providers p LEFT JOIN providers parent ON parent.id = p.parent_id
      ORDER BY p.active DESC, ${PROVIDER_ORDER.replace(/type/g, 'p.type')}, p.name`);
    const accounts = q.all(db, `SELECT u.id, u.full_name, u.email, u.active, u.provider_id, p.name AS provider_name
                                FROM users u JOIN providers p ON p.id = u.provider_id
                                WHERE u.role = 'provider' ORDER BY p.name`);
    const parents = q.all(db, `SELECT * FROM providers WHERE active = 1 AND type IN (${PARENT_TYPES.map(() => '?').join(',')}) ORDER BY name`, ...PARENT_TYPES);
    res.render('admin/providers', {
      title: 'الشبكة الطبية',
      providers, accounts, parents,
      PROVIDER_TYPES, PARENT_TYPES,
    });
  });

  r.post('/providers', (req, res) => {
    const name = text(req.body.name, { field: 'اسم مقدم الخدمة', max: 120, min: 3 });
    const type = oneOf(req.body.type, Object.keys(PROVIDER_TYPES), { field: 'النوع' });
    const city = String(req.body.city || '').trim().slice(0, 60) || null;
    const specialty = String(req.body.specialty || '').trim().slice(0, 80) || null;
    const phone = String(req.body.phone || '').trim().slice(0, 30) || null;
    let parentId = null;
    if (type === 'doctor') {
      parentId = id(req.body.parent_id, { field: 'المستشفى/العيادة التابع لها' });
      const parent = q.get(db, `SELECT * FROM providers WHERE id = ? AND type IN (${PARENT_TYPES.map(() => '?').join(',')})`, parentId, ...PARENT_TYPES);
      if (!parent) throw new HttpError(400, 'الطبيب لازم يكون تابع لمستشفى أو عيادة من الشبكة.');
      if (!specialty) throw new HttpError(400, 'اكتب تخصص الطبيب.');
    }
    const ins = q.run(db, `INSERT INTO providers (name, type, city, parent_id, specialty, phone, created_at)
                           VALUES (?,?,?,?,?,?,?)`, name, type, city, parentId, specialty, phone, nowIso());
    audit(db, req.user.id, 'provider.created', 'provider', ins.lastId, { name, type, parentId });
    setFlash(db, req, `تم إضافة ${name} للشبكة الطبية.`);
    res.redirect(303, `/admin/prices?provider=${ins.lastId}`);
  });

  r.post('/providers/:id/toggle', (req, res) => {
    const pid = id(req.params.id, { field: 'مقدم الخدمة' });
    const p = q.get(db, 'SELECT * FROM providers WHERE id = ?', pid);
    if (!p) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    q.run(db, 'UPDATE providers SET active = ? WHERE id = ?', p.active ? 0 : 1, pid);
    audit(db, req.user.id, p.active ? 'provider.disabled' : 'provider.enabled', 'provider', pid, null);
    setFlash(db, req, `تم ${p.active ? 'إيقاف' : 'تشغيل'} ${p.name}.`);
    res.redirect(303, '/admin/providers');
  });

  // إنشاء حساب دخول لمقدم خدمة من صفحة الشبكة
  r.post('/providers/:id/account', async (req, res) => {
    const pid = id(req.params.id, { field: 'مقدم الخدمة' });
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', pid);
    if (!provider) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    const fullName = text(req.body.full_name, { field: 'الاسم', max: 120, min: 3 });
    const mail = emailV(req.body.email);
    const pass = passwordV(req.body.password);
    if (q.get(db, 'SELECT id FROM users WHERE email = ?', mail)) throw new HttpError(409, 'البريد الإلكتروني مستخدم بالفعل.');
    const hash = await hashPassword(pass);
    const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, provider_id, created_at)
                           VALUES (?,?,?,'provider',?,?)`, mail, hash, fullName, pid, nowIso());
    audit(db, req.user.id, 'provider.account_created', 'user', ins.lastId, { email: mail, providerId: pid });
    setFlash(db, req, `تم إنشاء حساب دخول لـ ${provider.name} (${mail}).`);
    res.redirect(303, '/admin/providers');
  });

  // ===== قوائم الأسعار =====
  r.get('/prices', (req, res) => {
    const providers = q.all(db, `SELECT * FROM providers ORDER BY active DESC, ${PROVIDER_ORDER}, name`);
    if (!providers.length) {
      return res.render('admin/prices', { title: 'قوائم الأسعار', providers, provider: null, rows: [], PROVIDER_TYPES });
    }
    const wanted = Number(req.query.provider);
    const provider = providers.find((p) => Number(p.id) === wanted) || providers[0];
    const parent = provider.parent_id ? providers.find((p) => Number(p.id) === Number(provider.parent_id)) : null;
    const rows = priceListFor(db, provider.id);
    res.render('admin/prices', {
      title: 'قوائم الأسعار',
      providers, provider, parent, rows,
      PROVIDER_TYPES,
      saved: String(req.query.saved || ''),
    });
  });

  r.post('/prices', (req, res) => {
    const providerId = id(req.body.provider_id, { field: 'مقدم الخدمة' });
    const serviceId = id(req.body.service_id, { field: 'الخدمة' });
    const price = parseAmountToPiasters(req.body.price);
    if (!price) throw new HttpError(400, 'السعر غير صحيح (مثال: 1200 أو 1200.50).');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
    if (!provider) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    const service = q.get(db, 'SELECT * FROM services WHERE id = ?', serviceId);
    if (!service) throw new HttpError(404, 'الخدمة غير موجودة.');
    const note = String(req.body.note || '').trim().slice(0, 200) || null;
    q.run(db, `INSERT INTO price_list_items (provider_id, service_id, price_piasters, note, active, updated_by, updated_at)
               VALUES (?,?,?,?,1,?,?)
               ON CONFLICT(provider_id, service_id) DO UPDATE SET
                 price_piasters = excluded.price_piasters,
                 note = excluded.note,
                 active = 1,
                 updated_by = excluded.updated_by,
                 updated_at = excluded.updated_at`,
    providerId, serviceId, price, note, req.user.id, nowIso());
    audit(db, req.user.id, 'price.updated', 'provider', providerId, { serviceId, price });
    setFlash(db, req, `تم تحديث سعر «${service.name}» عند ${provider.name}.`);
    res.redirect(303, `/admin/prices?provider=${providerId}`);
  });

  r.post('/prices/:id/delete', (req, res) => {
    const itemId = id(req.params.id, { field: 'بند السعر' });
    const item = q.get(db, 'SELECT * FROM price_list_items WHERE id = ?', itemId);
    if (!item) throw new HttpError(404, 'بند السعر غير موجود.');
    q.run(db, 'DELETE FROM price_list_items WHERE id = ?', itemId);
    audit(db, req.user.id, 'price.removed', 'provider', item.provider_id, { serviceId: item.service_id });
    setFlash(db, req, 'تم حذف السعر الخاص، والخدمة رجعت لسعر التعاقد العام.');
    res.redirect(303, `/admin/prices?provider=${item.provider_id}`);
  });

  // ===== الخدمات =====
  r.get('/services', (req, res) => {
    const services = q.all(db, `SELECT s.*, (SELECT COUNT(*) FROM price_list_items pl WHERE pl.service_id = s.id AND pl.active = 1) AS providers_count
                                FROM services s ORDER BY s.active DESC, s.category, s.name`);
    res.render('admin/services', { title: 'الخدمات وأسعار التعاقد', services });
  });

  r.post('/services', (req, res) => {
    const code = text(req.body.code, { field: 'كود الخدمة', max: 20, min: 2 }).toUpperCase();
    if (!/^[A-Z0-9-]+$/.test(code)) throw new HttpError(400, 'كود الخدمة لازم حروف إنجليزية/أرقام/شرطة فقط.');
    const name = text(req.body.name, { field: 'اسم الخدمة', max: 120, min: 3 });
    const category = text(req.body.category, { field: 'التصنيف', max: 60, min: 2 });
    const price = parseAmountToPiasters(req.body.contract_price);
    if (!price) throw new HttpError(400, 'سعر التعاقد غير صحيح.');
    const shareBps = parsePercentToBps(req.body.patient_share_pct);
    if (shareBps === null) throw new HttpError(400, 'نسبة تحمل المريض لازم رقم من 0 إلى 100.');
    const adminBps = parsePercentToBps(req.body.admin_fee_pct);
    if (adminBps === null) throw new HttpError(400, 'نسبة المصاريف الإدارية لازم رقم من 0 إلى 100.');
    const capRaw = String(req.body.patient_share_cap || '').trim();
    const cap = capRaw ? parseAmountToPiasters(capRaw) : null;
    if (capRaw && !cap) throw new HttpError(400, 'سقف التحمل غير صحيح (سيبه فاضي لو مفيش سقف).');
    if (q.get(db, 'SELECT id FROM services WHERE code = ?', code)) throw new HttpError(409, 'كود الخدمة مستخدم بالفعل.');

    const ins = q.run(db, `INSERT INTO services
      (code, name, category, contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps)
      VALUES (?,?,?,?,?,?,?)`, code, name, category, price, shareBps, cap, adminBps);
    audit(db, req.user.id, 'service.created', 'service', ins.lastId, { code, name, price, shareBps, cap, adminBps });
    setFlash(db, req, `تم إضافة الخدمة ${name}.`);
    res.redirect(303, '/admin/services');
  });

  r.post('/services/:id/toggle', (req, res) => {
    const sid = id(req.params.id, { field: 'الخدمة' });
    const s = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!s) throw new HttpError(404, 'الخدمة غير موجودة.');
    q.run(db, 'UPDATE services SET active = ? WHERE id = ?', s.active ? 0 : 1, sid);
    audit(db, req.user.id, s.active ? 'service.disabled' : 'service.enabled', 'service', sid, null);
    setFlash(db, req, `تم ${s.active ? 'إيقاف' : 'تشغيل'} الخدمة ${s.name}.`);
    res.redirect(303, '/admin/services');
  });

  // ===== سجل الحركات =====
  r.get('/audit', (req, res) => {
    const events = q.all(db, `SELECT a.*, u.full_name AS actor_name FROM audit_events a
                              LEFT JOIN users u ON u.id = a.actor_id
                              ORDER BY a.id DESC LIMIT 200`);
    res.render('admin/audit', { title: 'سجل الحركات (مبسط)', events });
  });

  return r;
}
