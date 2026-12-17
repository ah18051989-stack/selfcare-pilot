import express from 'express';
import { q } from '../db/index.js';
import { requireAuth, setFlash, hashPassword, ROLES, ROLE_LABEL } from '../lib/auth.js';
import { requirePerm, MODULES, LEVELS, LEVEL_LABEL, PRESETS, permsOf } from '../lib/perms.js';
import { audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, parsePercentToBps } from '../lib/money.js';
import { PROVIDER_TYPES, PARENT_TYPES, priceListFor } from '../lib/pricing.js';
import { text, id, oneOf, email as emailV, password as passwordV, HttpError } from '../lib/validate.js';
import { listExchanges, engineName } from '../lib/assistant.js';
import { providerNetworkBrief } from '../lib/network-advice.js';

const PROVIDER_ORDER = `CASE type WHEN 'hospital' THEN 0 WHEN 'clinic' THEN 1 WHEN 'scan' THEN 2
  WHEN 'lab' THEN 3 WHEN 'pharmacy' THEN 4 ELSE 5 END`;

export default function adminRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);

  // ===== نظرة عامة =====
  r.get('/', requirePerm('reports', 'view'), (req, res) => {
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
    const monthly = q.all(db, `SELECT substr(c.created_at, 1, 7) AS ym,
        COUNT(*) AS claims, COALESCE(SUM(c.net_payable_piasters), 0) AS net,
        COALESCE(SUM(c.paid_piasters), 0) AS paid
      FROM claims c WHERE c.status <> 'rejected'
      GROUP BY ym ORDER BY ym DESC LIMIT 6`).reverse();
    const byCategory = q.all(db, `SELECT s.category,
        COUNT(*) AS claims, COALESCE(SUM(c.net_payable_piasters), 0) AS net
      FROM claims c JOIN services s ON s.id = c.service_id
      WHERE c.status <> 'rejected'
      GROUP BY s.category ORDER BY net DESC LIMIT 6`);
    const topProviders = q.all(db, `SELECT p.name, COUNT(c.id) AS claims,
        COALESCE(SUM(c.net_payable_piasters), 0) AS net, COALESCE(SUM(c.paid_piasters), 0) AS paid
      FROM claims c JOIN providers p ON p.id = c.provider_id
      GROUP BY p.id ORDER BY net DESC LIMIT 5`);
    const decisions = q.get(db, `SELECT
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN status IN ('pending','documents_requested') THEN 1 ELSE 0 END) AS open_count,
        ROUND(AVG(CASE WHEN decided_at IS NOT NULL THEN (julianday(decided_at) - julianday(created_at)) * 24 END), 1) AS avg_hours
      FROM approval_requests`);
    const docStats = q.get(db, `SELECT
        SUM(CASE WHEN status = 'requested' THEN 1 ELSE 0 END) AS requested,
        SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END) AS received,
        COUNT(*) AS total FROM documents`);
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
      monthly, byCategory, topProviders, decisions: decisions || {}, docStats: docStats || {},
      PROVIDER_TYPES, ROLE_LABEL,
    });
  });

  // ===== المستخدمون =====
  r.get('/users', requirePerm('users', 'view'), (req, res) => {
    const users = q.all(db, `SELECT u.*, p.name AS provider_name, p.type AS provider_type
                             FROM users u LEFT JOIN providers p ON p.id = u.provider_id
                             ORDER BY CASE u.role WHEN 'admin' THEN 0 WHEN 'approvals' THEN 1 WHEN 'claims' THEN 2
                                      WHEN 'provider' THEN 3 ELSE 4 END, u.id`);
    const providers = q.all(db, `SELECT * FROM providers WHERE active = 1 ORDER BY ${PROVIDER_ORDER}, name`);
    const withPerms = users.map((u) => ({
      ...u,
      permsList: MODULES.filter((m) => permsOf(u)[m.key]).map((m) => `${m.label}: ${LEVEL_LABEL[permsOf(u)[m.key]]}`),
      customPerms: Boolean(u.permissions) && u.role !== 'admin',
    }));
    res.render('admin/users', {
      title: 'المستخدمون والصلاحيات', users: withPerms, providers, ROLES, ROLE_LABEL, PROVIDER_TYPES,
      PRESETS, MODULES, LEVEL_LABEL,
    });
  });

  r.post('/users', requirePerm('users', 'create'), async (req, res) => {
    const fullName = text(req.body.full_name, { field: 'الاسم', max: 120, min: 3 });
    const mail = emailV(req.body.email);
    let role = oneOf(req.body.role, ROLES, { field: 'الدور' });
    const presetKey = String(req.body.preset || '').trim();
    const preset = PRESETS.find((p) => p.key === presetKey) || null;
    if (preset) role = preset.role;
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
    const permsJson = preset ? JSON.stringify(preset.perms) : null;
    const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, provider_id, permissions, created_at)
                           VALUES (?,?,?,?,?,?,?,?)`, mail, hash, fullName, role, employeeNo, providerId, permsJson, nowIso());
    audit(db, req.user.id, 'user.created', 'user', ins.lastId,
      { email: mail, role, providerId, preset: preset ? preset.key : null, permissions: preset ? preset.perms : null });
    setFlash(db, req, `تم إنشاء المستخدم ${fullName} بدور ${ROLE_LABEL[role]}${preset ? ` بقالب «${preset.label}»` : ''}.`);
    res.redirect(303, role === 'provider' ? '/admin/providers' : '/admin/users');
  });

  // ===== صلاحيات الحساب (بالبند) =====
  r.get('/users/:id/permissions', requirePerm('users', 'view'), (req, res) => {
    const uid = id(req.params.id, { field: 'المستخدم' });
    const u = q.get(db, `SELECT u.*, p.name AS provider_name FROM users u
                         LEFT JOIN providers p ON p.id = u.provider_id WHERE u.id = ?`, uid);
    if (!u) throw new HttpError(404, 'المستخدم غير موجود.');
    res.render('admin/user-permissions', {
      title: `صلاحيات ${u.full_name}`,
      target: u, MODULES, LEVELS, LEVEL_LABEL, PRESETS,
      perms: permsOf(u),
      custom: Boolean(u.permissions),
      ROLE_LABEL,
    });
  });

  r.post('/users/:id/permissions', requirePerm('users', 'edit'), (req, res) => {
    const uid = id(req.params.id, { field: 'المستخدم' });
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'المستخدم غير موجود.');
    if (u.role === 'admin') throw new HttpError(409, 'حساب المسؤول عنده كل الصلاحيات دايمًا ومينفعش يتقفل.');

    const before = permsOf(u);
    if (String(req.body.reset) === '1') {
      q.run(db, 'UPDATE users SET permissions = NULL WHERE id = ?', uid);
      audit(db, req.user.id, 'user.permissions_reset', 'user', uid, { before });
      setFlash(db, req, `تم رجوع صلاحيات ${u.full_name} لصلاحيات الدور الافتراضية.`);
      return res.redirect(303, `/admin/users/${uid}/permissions`);
    }

    const chosen = {};
    for (const m of MODULES) {
      const level = String(req.body[`perm_${m.key}`] || 'none');
      if (LEVELS[level] && level !== 'none') chosen[m.key] = level;
    }
    const json = JSON.stringify(chosen);
    q.run(db, 'UPDATE users SET permissions = ? WHERE id = ?', json, uid);
    audit(db, req.user.id, 'user.permissions_changed', 'user', uid, { before, after: chosen });
    setFlash(db, req, `تم تحديث صلاحيات ${u.full_name} (${Object.keys(chosen).length} وحدة) — بتتطبق على طول من غير ما يخرج من الحساب.`);
    res.redirect(303, `/admin/users/${uid}/permissions`);
  });

  r.post('/users/:id/toggle', requirePerm('users', 'edit'), (req, res) => {
    const uid = id(req.params.id, { field: 'المستخدم' });
    if (uid === req.user.id) throw new HttpError(400, 'مش ممكن توقف حسابك انت.');
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'المستخدم غير موجود.');
    if (u.role === 'admin' && req.user.role !== 'admin') {
      throw new HttpError(403, 'حساب المسؤول مينفعش يتوقف إلا من مسؤول تاني.');
    }
    if (u.role === 'admin' && u.active) {
      const activeAdmins = Number(q.get(db, "SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND active = 1")?.c || 0);
      if (activeAdmins <= 1) throw new HttpError(409, 'ده آخر حساب مسؤول شغال — مينفعش يتوقف.');
    }
    q.run(db, 'UPDATE users SET active = ? WHERE id = ?', u.active ? 0 : 1, uid);
    audit(db, req.user.id, u.active ? 'user.disabled' : 'user.enabled', 'user', uid, null);
    setFlash(db, req, `تم ${u.active ? 'إيقاف' : 'تشغيل'} حساب ${u.full_name}.`);
    res.redirect(303, '/admin/users');
  });

  r.post('/users/:id/password', requirePerm('users', 'edit'), async (req, res) => {
    const uid = id(req.params.id, { field: 'المستخدم' });
    const pass = passwordV(req.body.password);
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'المستخدم غير موجود.');
    if (u.role === 'admin' && req.user.role !== 'admin' && uid !== req.user.id) {
      throw new HttpError(403, 'كلمة مرور حساب المسؤول مينفعش تتغير إلا من مسؤول تاني.');
    }
    const hash = await hashPassword(pass);
    q.run(db, 'UPDATE users SET password_hash = ? WHERE id = ?', hash, uid);
    const revoked = q.run(db, 'DELETE FROM sessions WHERE user_id = ?', uid);
    audit(db, req.user.id, 'user.password_changed', 'user', uid, { sessionsRevoked: revoked.changes });
    setFlash(db, req, `تم تغيير كلمة مرور ${u.full_name} وسحب ${revoked.changes} جلسة مفتوحة. الكلمة الجديدة بتنفع من الدخول الجاي.`);
    res.redirect(303, '/admin/users');
  });

  // ===== الشبكة الطبية =====
  r.get('/providers', requirePerm('network', 'view'), (req, res) => {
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

  r.post('/providers', requirePerm('network', 'create'), (req, res) => {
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

  r.post('/providers/:id/toggle', requirePerm('network', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'مقدم الخدمة' });
    const p = q.get(db, 'SELECT * FROM providers WHERE id = ?', pid);
    if (!p) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    q.run(db, 'UPDATE providers SET active = ? WHERE id = ?', p.active ? 0 : 1, pid);
    audit(db, req.user.id, p.active ? 'provider.disabled' : 'provider.enabled', 'provider', pid, null);
    setFlash(db, req, `تم ${p.active ? 'إيقاف' : 'تشغيل'} ${p.name}.`);
    res.redirect(303, '/admin/providers');
  });

  // إنشاء حساب دخول لمقدم خدمة من صفحة الشبكة
  r.post('/providers/:id/account', requirePerm('network', 'edit'), async (req, res) => {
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
  r.get('/prices', requirePerm('prices', 'view'), (req, res) => {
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
      networkBrief: providerNetworkBrief(db, provider.id),
      saved: String(req.query.saved || ''),
    });
  });

  r.post('/prices', requirePerm('prices', 'create'), (req, res) => {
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

  r.post('/prices/:id/delete', requirePerm('prices', 'edit'), (req, res) => {
    const itemId = id(req.params.id, { field: 'بند السعر' });
    const item = q.get(db, 'SELECT * FROM price_list_items WHERE id = ?', itemId);
    if (!item) throw new HttpError(404, 'بند السعر غير موجود.');
    q.run(db, 'DELETE FROM price_list_items WHERE id = ?', itemId);
    audit(db, req.user.id, 'price.removed', 'provider', item.provider_id, { serviceId: item.service_id });
    setFlash(db, req, 'تم حذف السعر الخاص، والخدمة رجعت لسعر التعاقد العام.');
    res.redirect(303, `/admin/prices?provider=${item.provider_id}`);
  });

  // ===== الخدمات =====
  r.get('/services', requirePerm('catalog', 'view'), (req, res) => {
    const services = q.all(db, `SELECT s.*, (SELECT COUNT(*) FROM price_list_items pl WHERE pl.service_id = s.id AND pl.active = 1) AS providers_count
                                FROM services s ORDER BY s.active DESC, s.category, s.name`);
    res.render('admin/services', { title: 'الخدمات وأسعار التعاقد', services });
  });

  r.post('/services', requirePerm('catalog', 'create'), (req, res) => {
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

    const description = String(req.body.description || '').trim().slice(0, 300) || null;
    const unit = String(req.body.unit || '').trim().slice(0, 40) || null;
    const requiresPreapproval = String(req.body.requires_preapproval || '1') === '0' ? 0 : 1;
    const limitRaw = String(req.body.annual_limit_count || '').trim();
    let annualLimit = null;
    if (limitRaw) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n <= 0 || n > 365) throw new HttpError(400, 'الحد السنوي لازم رقم صحيح من 1 إلى 365 (أو سيبه فاضي).');
      annualLimit = n;
    }

    const ins = q.run(db, `INSERT INTO services
      (code, name, category, description, unit, requires_preapproval, annual_limit_count,
       contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    code, name, category, description, unit, requiresPreapproval, annualLimit, price, shareBps, cap, adminBps);
    audit(db, req.user.id, 'service.created', 'service', ins.lastId, { code, name, price, shareBps, cap, adminBps });
    setFlash(db, req, `تم إضافة الخدمة ${name}.`);
    res.redirect(303, '/admin/services');
  });

  // تعديل بيانات الكتالوج (وصف/وحدة/موافقة مسبقة/حد سنوي)
  r.post('/services/:id/catalog', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'الخدمة' });
    const service = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!service) throw new HttpError(404, 'الخدمة غير موجودة.');
    const description = String(req.body.description || '').trim().slice(0, 300) || null;
    const unit = String(req.body.unit || '').trim().slice(0, 40) || null;
    const requiresPreapproval = String(req.body.requires_preapproval || '') === '1' ? 1 : 0;
    const limitRaw = String(req.body.annual_limit_count || '').trim();
    let annualLimit = null;
    if (limitRaw) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n <= 0 || n > 365) throw new HttpError(400, 'الحد السنوي لازم رقم صحيح من 1 إلى 365 (أو سيبه فاضي).');
      annualLimit = n;
    }
    q.run(db, `UPDATE services SET description = ?, unit = ?, requires_preapproval = ?, annual_limit_count = ? WHERE id = ?`,
      description, unit, requiresPreapproval, annualLimit, sid);
    audit(db, req.user.id, 'service.catalog_updated', 'service', sid, { description, unit, requiresPreapproval, annualLimit });
    setFlash(db, req, `تم تحديث بيانات «${service.name}» في الكتالوج.`);
    res.redirect(303, '/admin/services');
  });

  r.post('/services/:id/toggle', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'الخدمة' });
    const s = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!s) throw new HttpError(404, 'الخدمة غير موجودة.');
    q.run(db, 'UPDATE services SET active = ? WHERE id = ?', s.active ? 0 : 1, sid);
    audit(db, req.user.id, s.active ? 'service.disabled' : 'service.enabled', 'service', sid, null);
    setFlash(db, req, `تم ${s.active ? 'إيقاف' : 'تشغيل'} الخدمة ${s.name}.`);
    res.redirect(303, '/admin/services');
  });

  // ===== سجل الحركات =====
  r.get('/audit', requirePerm('reports', 'view'), (req, res) => {
    const events = q.all(db, `SELECT a.*, u.full_name AS actor_name FROM audit_events a
                              LEFT JOIN users u ON u.id = a.actor_id
                              ORDER BY a.id DESC LIMIT 200`);
    res.render('admin/audit', { title: 'سجل الحركات (مبسط)', events });
  });

  // ===== سجل محادثات المساعدين (مساعد لمساعد) =====
  r.get('/assistant-log', requirePerm('reports', 'view'), (req, res) => {
    const status = String(req.query.status || '').trim();
    const exchanges = listExchanges(db, { status, limit: 300 });
    const stats = q.get(db, `SELECT
        (SELECT COUNT(*) FROM assistant_exchanges) AS total,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE status = 'pending') AS pending,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE status = 'answered') AS answered,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE status = 'refused') AS refused,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE prescribed_service_id IS NOT NULL) AS prescribed`);
    res.render('admin/assistant-log', { title: 'سجل محادثات المساعدين', exchanges, status, stats, engine: engineName() });
  });

  return r;
}
