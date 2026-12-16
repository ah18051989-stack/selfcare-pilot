import express from 'express';
import { q } from '../db/index.js';
import { requireRole, setFlash, hashPassword, ROLES, ROLE_LABEL } from '../lib/auth.js';
import { audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, parsePercentToBps } from '../lib/money.js';
import { text, id, oneOf, email as emailV, password as passwordV, HttpError } from '../lib/validate.js';

const PROVIDER_TYPES = { hospital: 'مستشفى', clinic: 'عيادة', lab: 'معمل', pharmacy: 'صيدلية', scan: 'مركز أشعة' };

export default function adminRoutes(db) {
  const r = express.Router();
  r.use(requireRole('admin'));

  r.get('/', (req, res) => {
    const stats = q.get(db, `SELECT
        (SELECT COUNT(*) FROM users WHERE active = 1) AS users,
        (SELECT COUNT(*) FROM providers WHERE active = 1) AS providers,
        (SELECT COUNT(*) FROM services WHERE active = 1) AS services,
        (SELECT COUNT(*) FROM approval_requests) AS requests,
        (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open_requests,
        (SELECT COUNT(*) FROM claims) AS claims,
        (SELECT COALESCE(SUM(net_payable_piasters), 0) FROM claims WHERE status IN ('paid','partially_paid')) AS billed,
        (SELECT COALESCE(SUM(paid_piasters), 0) FROM claims) AS paid_out`);
    const users = q.all(db, 'SELECT * FROM users ORDER BY role, id');
    const providers = q.all(db, 'SELECT * FROM providers ORDER BY active DESC, name');
    const services = q.all(db, 'SELECT * FROM services ORDER BY active DESC, category, name');
    res.render('admin/dashboard', {
      title: 'لوحة المسؤول',
      stats: stats || {}, users, providers, services,
      ROLES, ROLE_LABEL, PROVIDER_TYPES,
    });
  });

  r.post('/users', async (req, res) => {
    const fullName = text(req.body.full_name, { field: 'الاسم', max: 120, min: 3 });
    const mail = emailV(req.body.email);
    const role = oneOf(req.body.role, ROLES, { field: 'الدور' });
    const pass = passwordV(req.body.password);
    const employeeNo = String(req.body.employee_no || '').trim().slice(0, 30) || null;
    if (q.get(db, 'SELECT id FROM users WHERE email = ?', mail)) {
      throw new HttpError(409, 'البريد الإلكتروني مستخدم بالفعل.');
    }
    const hash = await hashPassword(pass);
    const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, created_at)
                           VALUES (?,?,?,?,?,?)`, mail, hash, fullName, role, employeeNo, nowIso());
    audit(db, req.user.id, 'user.created', 'user', ins.lastId, { email: mail, role });
    setFlash(db, req, `تم إنشاء المستخدم ${fullName} بدور ${ROLE_LABEL[role]}.`);
    res.redirect(303, '/admin');
  });

  r.post('/users/:id/toggle', (req, res) => {
    const uid = id(req.params.id, { field: 'المستخدم' });
    if (uid === req.user.id) throw new HttpError(400, 'مش ممكن توقف حسابك انت.');
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'المستخدم غير موجود.');
    q.run(db, 'UPDATE users SET active = ? WHERE id = ?', u.active ? 0 : 1, uid);
    audit(db, req.user.id, u.active ? 'user.disabled' : 'user.enabled', 'user', uid, null);
    setFlash(db, req, `تم ${u.active ? 'إيقاف' : 'تشغيل'} حساب ${u.full_name}.`);
    res.redirect(303, '/admin');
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
    res.redirect(303, '/admin');
  });

  r.post('/providers', (req, res) => {
    const name = text(req.body.name, { field: 'اسم مقدم الخدمة', max: 120, min: 3 });
    const type = oneOf(req.body.type, Object.keys(PROVIDER_TYPES), { field: 'النوع' });
    const city = String(req.body.city || '').trim().slice(0, 60) || null;
    const ins = q.run(db, 'INSERT INTO providers (name, type, city) VALUES (?,?,?)', name, type, city);
    audit(db, req.user.id, 'provider.created', 'provider', ins.lastId, { name, type });
    setFlash(db, req, `تم إضافة مقدم الخدمة ${name}.`);
    res.redirect(303, '/admin');
  });

  r.post('/providers/:id/toggle', (req, res) => {
    const pid = id(req.params.id, { field: 'مقدم الخدمة' });
    const p = q.get(db, 'SELECT * FROM providers WHERE id = ?', pid);
    if (!p) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    q.run(db, 'UPDATE providers SET active = ? WHERE id = ?', p.active ? 0 : 1, pid);
    audit(db, req.user.id, p.active ? 'provider.disabled' : 'provider.enabled', 'provider', pid, null);
    res.redirect(303, '/admin');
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
    res.redirect(303, '/admin');
  });

  r.post('/services/:id/toggle', (req, res) => {
    const sid = id(req.params.id, { field: 'الخدمة' });
    const s = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!s) throw new HttpError(404, 'الخدمة غير موجودة.');
    q.run(db, 'UPDATE services SET active = ? WHERE id = ?', s.active ? 0 : 1, sid);
    audit(db, req.user.id, s.active ? 'service.disabled' : 'service.enabled', 'service', sid, null);
    res.redirect(303, '/admin');
  });

  r.get('/audit', (req, res) => {
    const events = q.all(db, `SELECT a.*, u.full_name AS actor_name FROM audit_events a
                              LEFT JOIN users u ON u.id = a.actor_id
                              ORDER BY a.id DESC LIMIT 200`);
    res.render('admin/audit', { title: 'سجل الحركات (مبسط)', events });
  });

  return r;
}
