import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash, hashPassword, ROLES, ROLE_LABEL, ACT_AS_COOKIE } from '../lib/auth.js';
import { requirePerm, MODULES, LEVELS, LEVEL_LABEL, PRESETS, permsOf } from '../lib/perms.js';
import { audit } from '../lib/notify.js';
import { ensureTiers, tiersOf } from '../lib/provider-tiers.js';
import { nowIso } from '../lib/dates.js';
import { SUBSCRIBER_TYPES, needsPrincipal } from '../lib/subscribers.js';
import { parseAmountToPiasters, parsePercentToBps, computeClaim, formatEGP } from '../lib/money.js';
import { PROVIDER_TYPES, PARENT_TYPES, priceListFor, effectivePrice } from '../lib/pricing.js';
import { text, id, oneOf, email as emailV, password as passwordV, HttpError, safeBack } from '../lib/validate.js';
import { refreshAnalytics } from '../lib/balances.js';
import { listExchanges, engineName } from '../lib/assistant.js';
import { providerNetworkBrief } from '../lib/network-advice.js';
import { performerTypesFor } from '../lib/perform.js';
import { APPROVAL_MODES, APPROVAL_LABEL_KEY, diagnosesForService } from '../lib/approval-rules.js';

const PROVIDER_ORDER = `CASE type WHEN 'hospital' THEN 0 WHEN 'clinic' THEN 1 WHEN 'scan' THEN 2
  WHEN 'lab' THEN 3 WHEN 'pharmacy' THEN 4 ELSE 5 END`;

export default function adminRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);

  // كاش قصير للشاشة الرئيسية: نفس الأرقام لمدة 30 ثانية (شاشة عرض، مش حركة فلوس)
  const overviewCache = { at: 0, data: null };
  const OVERVIEW_TTL_MS = 30000;

  // ===== Overview =====
  r.get('/', requirePerm('reports', 'view'), (req, res) => {
    if (overviewCache.data && Date.now() - overviewCache.at < OVERVIEW_TTL_MS) {
      return res.render('admin/overview', { ...overviewCache.data, title: overviewCache.data.title });
    }
    // كل الأرقام العددية في استعلام واحد: كل استعلام = رحلة شبكة للقاعدة (Neon)، فدمجهم هو اللي بينزّل الزمن
    const counts = q.get(db, `SELECT
        (SELECT COUNT(*) FROM users WHERE active = 1) AS users,
        (SELECT COUNT(*) FROM users WHERE role = 'provider' AND active = 1) AS provider_users,
        (SELECT COUNT(*) FROM providers WHERE active = 1) AS providers,
        (SELECT COUNT(*) FROM providers WHERE type = 'doctor' AND active = 1) AS doctors,
        (SELECT COUNT(*) FROM services WHERE active = 1) AS services,
        (SELECT COUNT(*) FROM price_list_items WHERE active = 1) AS prices,
        (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open_requests,
        (SELECT COUNT(*) FROM claims WHERE status = 'rejected') AS rejected_claims,
        (SELECT COALESCE(SUM(invoices), 0) FROM provider_balances) AS live_claims,
        (SELECT COALESCE(SUM(open_invoices), 0) FROM provider_balances) AS open_claims,
        (SELECT COALESCE(SUM(billed_piasters), 0) FROM provider_balances) AS billed,
        (SELECT COALESCE(SUM(paid_piasters), 0) FROM provider_balances) AS paid_out,
        (SELECT approved_count FROM approval_stats WHERE id = 1) AS approved_count,
        (SELECT rejected_count FROM approval_stats WHERE id = 1) AS rejected_count,
        (SELECT decided_count FROM approval_stats WHERE id = 1) AS decided_count,
        (SELECT decided_hours_sum FROM approval_stats WHERE id = 1) AS decided_hours_sum,
        (SELECT SUM(CASE WHEN status = 'requested' THEN 1 ELSE 0 END) FROM documents) AS docs_requested,
        (SELECT SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END) FROM documents) AS docs_received,
        (SELECT COUNT(*) FROM documents) AS docs_total`) || {};
    const stats = {
      users: counts.users, provider_users: counts.provider_users, providers: counts.providers,
      doctors: counts.doctors, services: counts.services, prices: counts.prices,
      open_requests: counts.open_requests,
      claims: Number(counts.live_claims || 0) + Number(counts.rejected_claims || 0),
      open_claims: Number(counts.open_claims || 0),
      billed: Number(counts.billed || 0),
      paid_out: Number(counts.paid_out || 0),
    };
    const docStats = {
      requested: counts.docs_requested === null ? null : Number(counts.docs_requested || 0),
      received: counts.docs_received === null ? null : Number(counts.docs_received || 0),
      total: Number(counts.docs_total || 0),
    };
    const decidedCount = Number(counts.decided_count || 0);
    const decisions = {
      approved: Number(counts.approved_count || 0),
      rejected: Number(counts.rejected_count || 0),
      open_count: Number(counts.open_requests || 0),
      decided_count: decidedCount,
      avg_hours: decidedCount ? Math.round((Number(counts.decided_hours_sum || 0) / decidedCount) * 10) / 10 : null,
    };
    // قائمة المقدمين مرة واحدة: منها قائمة البحث، وأعلى 5 بالأرصدة
    const network = q.all(db, `SELECT p.*, COALESCE(acc.accounts, 0) AS accounts, COALESCE(pr.prices, 0) AS prices,
                                     COALESCE(pb.invoices, 0) AS bal_invoices, COALESCE(pb.net_piasters, 0) AS net_piasters,
                                     COALESCE(pb.paid_piasters, 0) AS paid_piasters
                              FROM providers p
                              LEFT JOIN (SELECT provider_id, COUNT(*) AS accounts FROM users WHERE provider_id IS NOT NULL GROUP BY provider_id) acc ON acc.provider_id = p.id
                              LEFT JOIN (SELECT provider_id, COUNT(*) AS prices FROM price_list_items GROUP BY provider_id) pr ON pr.provider_id = p.id
                              LEFT JOIN provider_balances pb ON pb.provider_id = p.id
                              ORDER BY p.active DESC, ${PROVIDER_ORDER.replace(/\btype\b/g, 'p.type')}, p.name`);
    const swProviders = network.filter((p) => Number(p.active) === 1)
      .map((p) => ({ id: p.id, name: p.name }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .slice(0, 200);
    const topProviders = [...network]
      .sort((a, b) => Number(b.net_piasters || 0) - Number(a.net_piasters || 0))
      .slice(0, 5)
      .map((p) => ({ name: p.name, claims: p.bal_invoices, net: p.net_piasters, paid: p.paid_piasters }));
    const recentEvents = q.all(db, `SELECT a.*, u.full_name AS actor_name FROM audit_events a
                                    LEFT JOIN users u ON u.id = a.actor_id
                                    ORDER BY a.id DESC LIMIT 8`);
    const recentRequests = q.all(db, `SELECT ar.*, s.name AS service_name, p.name AS provider_name, m.full_name AS member_name
                                      FROM approval_requests ar
                                      JOIN services s ON s.id = ar.service_id
                                      JOIN providers p ON p.id = ar.provider_id
                                      JOIN users m ON m.id = ar.member_id
                                      ORDER BY ar.created_at DESC LIMIT 6`);
    // تحليلات الشهور والفئات في استعلام واحد؛ التحديث التلقائي بيحصل بس لو البيانات قديمة
    let rollupRows = q.all(db, "SELECT kind, key, claims, net, paid, updated_at FROM claims_rollup WHERE kind IN ('month','category')");
    const freshest = rollupRows.reduce((mx, row) => Math.max(mx, new Date(row.updated_at || 0).getTime()), 0);
    if (!rollupRows.length || Date.now() - freshest > 300000) {
      refreshAnalytics(db);
      rollupRows = q.all(db, "SELECT kind, key, claims, net, paid, updated_at FROM claims_rollup WHERE kind IN ('month','category')");
    }
    const monthly = rollupRows.filter((row) => row.kind === 'month')
      .sort((a, b) => String(a.key).localeCompare(String(b.key))).slice(-6)
      .map((row) => ({ ym: row.key, claims: Number(row.claims), net: Number(row.net), paid: Number(row.paid) }));
    const byCategory = rollupRows.filter((row) => row.kind === 'category')
      .sort((a, b) => Number(b.net) - Number(a.net)).slice(0, 6)
      .map((row) => ({ category: row.key, claims: Number(row.claims), net: Number(row.net) }));
    const viewData = {
      swProviders,
      title: 'Administration dashboard',
      // الجدول في النظرة بيعرض أول 20 مقدم بس — القائمة الكاملة على /admin/providers
      network: network.slice(0, 20),
      networkTotal: network.length,
      stats, recentEvents, recentRequests,
      monthly, byCategory, topProviders, decisions, docStats,
      PROVIDER_TYPES, ROLE_LABEL,
    };
    overviewCache.data = viewData;
    overviewCache.at = Date.now();
    res.render('admin/overview', viewData);
  });

  // ===== Users =====
  // Admin testing aid: act as a provider (and stop acting).
  r.get('/act-as/:id', requirePerm('users', 'view'), (req, res) => {
    if (req.user.role !== 'admin') throw new HttpError(403, 'Only an administrator can switch provider context.');
    const id = Number(req.params.id);
    const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https');
    const bits = [`${ACT_AS_COOKIE}=${id > 0 ? encodeURIComponent(String(id)) : ''}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${id > 0 ? 43200 : 0}`];
    if (secure) bits.push('Secure');
    res.setHeader('Set-Cookie', bits.join('; '));
    res.redirect(safeBack(req.query.back, '/admin'));
  });

  r.get('/users', requirePerm('users', 'view'), (req, res) => {
    const programOptions = q.all(db, `SELECT pp.id, pp.name, pp.name_ar, pp.annual_max_piasters, p.policy_no, p.name AS policy_name
      FROM policy_programs pp JOIN policies p ON p.id = pp.policy_id WHERE pp.active = 1 ORDER BY p.policy_no, pp.id`);
    // 50 ألف حساب: مفيش تحميل كامل — بحث على السيرفر + حد أقصى 100 + صفحات
    const term = String(req.query.q || '').trim().slice(0, 60);
    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = 100;
    const like = `%${term.toLowerCase()}%`;
    const where = term
      ? `WHERE (LOWER(u.full_name) LIKE ? OR LOWER(u.email) LIKE ? OR LOWER(COALESCE(u.employee_no, '')) LIKE ?)`
      : '';
    const params = term ? [like, like, like] : [];
    const total = Number(q.get(db, `SELECT COUNT(*) AS c FROM users u ${where}`, ...params)?.c || 0);
    const users = q.all(db, `SELECT u.*, p.name AS provider_name, p.type AS provider_type
                             FROM users u LEFT JOIN providers p ON p.id = u.provider_id
                             ${where}
                             ORDER BY CASE u.role WHEN 'admin' THEN 0 WHEN 'approvals' THEN 1 WHEN 'claims' THEN 2
                                      WHEN 'provider' THEN 3 ELSE 4 END, u.id
                             LIMIT ? OFFSET ?`, ...params, perPage, (page - 1) * perPage);
    const providers = q.all(db, `SELECT * FROM providers WHERE active = 1 ORDER BY ${PROVIDER_ORDER}, name LIMIT 500`);
    const withPerms = users.map((u) => ({
      ...u,
      permsList: MODULES.filter((m) => permsOf(u)[m.key]).map((m) => `${m.label}: ${LEVEL_LABEL[permsOf(u)[m.key]]}`),
      customPerms: Boolean(u.permissions) && u.role !== 'admin',
    }));
    res.render('admin/users', {
      title: 'Users & permissions', users: withPerms, providers, programOptions, term, page, total, perPage, ROLES, ROLE_LABEL, PROVIDER_TYPES,
      PRESETS, MODULES, LEVEL_LABEL,
    });
  });

  r.post('/users', requirePerm('users', 'create'), async (req, res) => {
    const fullName = text(req.body.full_name, { field: 'name', max: 120, min: 3 });
    const mail = emailV(req.body.email);
    let role = oneOf(req.body.role, ROLES, { field: 'role' });
    const presetKey = String(req.body.preset || '').trim();
    const preset = PRESETS.find((p) => p.key === presetKey) || null;
    if (preset) role = preset.role;
    const pass = passwordV(req.body.password);
    const employeeNo = String(req.body.employee_no || '').trim().slice(0, 30) || null;
    let providerId = null;
    if (role === 'provider') {
      providerId = id(req.body.provider_id, { field: 'provider' });
      const provider = q.get(db, 'SELECT id FROM providers WHERE id = ?', providerId);
      if (!provider) throw new HttpError(400, 'The selected provider does not exist.');
    }
    // المشترك لازم يتبع وثيقة وبرنامج علاجي، وحدود البرنامج هي حدوده هو
    let policyId = null;
    let programId = null;
    if (role === 'member') {
      programId = id(req.body.program_id, { field: 'program' });
      const program = q.get(db, 'SELECT id, policy_id FROM policy_programs WHERE id = ?', programId);
      if (!program) throw new HttpError(400, 'The selected program does not exist.');
      policyId = Number(program.policy_id);
      if (req.body.policy_id) {
        const chosen = id(req.body.policy_id, { field: 'policy' });
        if (chosen !== policyId) throw new HttpError(409, 'The chosen program does not belong to the member policy.');
      }
    }
    if (q.get(db, 'SELECT id FROM users WHERE email = ?', mail)) {
      throw new HttpError(409, 'The email address is already in use.');
    }
    const hash = await hashPassword(pass);
    const permsJson = preset ? JSON.stringify(preset.perms) : null;
    const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, provider_id, policy_id, program_id, permissions, created_at)
                           VALUES (?,?,?,?,?,?,?,?,?,?)`, mail, hash, fullName, role, employeeNo, providerId, policyId, programId, permsJson, nowIso());
    audit(db, req.user.id, 'user.created', 'user', ins.lastId,
      { email: mail, role, providerId, preset: preset ? preset.key : null, permissions: preset ? preset.perms : null });
    setFlash(db, req, preset
      ? msgFor(req)('User {name} created with role {role} using the "{preset}" preset.', { name: fullName, role: ROLE_LABEL[role], preset: preset.label })
      : msgFor(req)('User {name} created with role {role}.', { name: fullName, role: ROLE_LABEL[role] }));
    res.redirect(303, role === 'provider' ? '/admin/providers' : '/admin/users');
  });

  // ===== Account permissions (by module) =====
  r.get('/users/:id/permissions', requirePerm('users', 'view'), (req, res) => {
    const uid = id(req.params.id, { field: 'user' });
    const u = q.get(db, `SELECT u.*, p.name AS provider_name FROM users u
                         LEFT JOIN providers p ON p.id = u.provider_id WHERE u.id = ?`, uid);
    if (!u) throw new HttpError(404, 'User not found.');
    res.render('admin/user-permissions', {
      title: `Permissions — ${u.full_name}`,
      target: u, MODULES, LEVELS, LEVEL_LABEL, PRESETS,
      perms: permsOf(u),
      custom: Boolean(u.permissions),
      ROLE_LABEL,
    });
  });

  r.post('/users/:id/permissions', requirePerm('users', 'edit'), (req, res) => {
    const uid = id(req.params.id, { field: 'user' });
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'User not found.');
    if (u.role === 'admin') throw new HttpError(409, 'The administrator account always has every permission and cannot be limited.');

    const before = permsOf(u);
    if (String(req.body.reset) === '1') {
      q.run(db, 'UPDATE users SET permissions = NULL WHERE id = ?', uid);
      audit(db, req.user.id, 'user.permissions_reset', 'user', uid, { before });
      setFlash(db, req, msgFor(req)('Permissions of {name} were reset to the role defaults.', { name: u.full_name }));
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
    setFlash(db, req, msgFor(req)('Permissions of {name} updated ({count} modules) and apply immediately without a new sign-in.', { name: u.full_name, count: Object.keys(chosen).length }));
    res.redirect(303, `/admin/users/${uid}/permissions`);
  });

  r.post('/users/:id/toggle', requirePerm('users', 'edit'), (req, res) => {
    const uid = id(req.params.id, { field: 'user' });
    if (uid === req.user.id) throw new HttpError(400, 'You cannot deactivate your own account.');
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'User not found.');
    if (u.role === 'admin' && req.user.role !== 'admin') {
      throw new HttpError(403, 'The administrator account can only be deactivated by another administrator.');
    }
    if (u.role === 'admin' && u.active) {
      const activeAdmins = Number(q.get(db, "SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND active = 1")?.c || 0);
      if (activeAdmins <= 1) throw new HttpError(409, 'This is the last active administrator account — it cannot be deactivated.');
    }
    q.run(db, 'UPDATE users SET active = ? WHERE id = ?', u.active ? 0 : 1, uid);
    audit(db, req.user.id, u.active ? 'user.disabled' : 'user.enabled', 'user', uid, null);
    setFlash(db, req, u.active
      ? msgFor(req)('Account {name} deactivated.', { name: u.full_name })
      : msgFor(req)('Account {name} activated.', { name: u.full_name }));
    res.redirect(303, '/admin/users');
  });

  r.post('/users/:id/password', requirePerm('users', 'edit'), async (req, res) => {
    const uid = id(req.params.id, { field: 'user' });
    const pass = passwordV(req.body.password);
    const u = q.get(db, 'SELECT * FROM users WHERE id = ?', uid);
    if (!u) throw new HttpError(404, 'User not found.');
    if (u.role === 'admin' && req.user.role !== 'admin' && uid !== req.user.id) {
      throw new HttpError(403, 'The administrator password can only be changed by another administrator.');
    }
    const hash = await hashPassword(pass);
    q.run(db, 'UPDATE users SET password_hash = ? WHERE id = ?', hash, uid);
    const revoked = q.run(db, 'DELETE FROM sessions WHERE user_id = ?', uid);
    audit(db, req.user.id, 'user.password_changed', 'user', uid, { sessionsRevoked: revoked.changes });
    setFlash(db, req, msgFor(req)('Password changed for {name} and {count} open session(s) revoked. The new password works from the next sign-in.', { name: u.full_name, count: revoked.changes }));
    res.redirect(303, '/admin/users');
  });


  // ===== Companies and their policies =====
  r.get('/policies', requirePerm('policies', 'view'), (req, res) => {
    const companies = q.all(db, `SELECT c.*,
        (SELECT COUNT(*) FROM policies p WHERE p.company_id = c.id) AS policies
      FROM companies c ORDER BY c.active DESC, c.name`);
    const policies = q.all(db, `SELECT p.*, c.name AS company_name,
        (SELECT COUNT(*) FROM users u WHERE u.policy_id = p.id) AS members,
        (SELECT COUNT(*) FROM policy_coverages pc WHERE pc.policy_id = p.id) AS rules,
        (SELECT COUNT(*) FROM policy_exceptions e WHERE e.policy_id = p.id AND e.status = 'pending') AS pending
      FROM policies p JOIN companies c ON c.id = p.company_id
      ORDER BY p.status, p.end_date DESC`);
    const members = q.all(db, `SELECT u.id, u.full_name, u.email, u.policy_id, u.gender
      FROM users u WHERE u.role = 'member' ORDER BY u.full_name`);
    res.render('admin/policies', {
      title: 'Companies & policies', companies, policies, members,
      today: new Date().toISOString().slice(0, 10),
    });
  });

  r.post('/companies', requirePerm('policies', 'create'), (req, res) => {
    const name = text(req.body.name, { field: 'company name', max: 120, min: 2 });
    const code = String(req.body.code || '').trim().toUpperCase().slice(0, 20) || null;
    const contact = String(req.body.contact_email || '').trim().slice(0, 120) || null;
    const phone = String(req.body.phone || '').trim().slice(0, 30) || null;
    // مدة دورة السداد: حقل في العقد، والشبكة الطبية هي اللي بتحطه (افتراضي 60 يوم)
    const settlementDays = Number(req.body.settlement_days || 60);
    if (!Number.isInteger(settlementDays) || settlementDays < 1 || settlementDays > 365) {
      throw new HttpError(400, 'The settlement cycle must be between 1 and 365 days.');
    }
    const ins = q.run(db, `INSERT INTO companies (name, code, contact_email, phone, created_at) VALUES (?,?,?,?,?)`,
      name, code, contact, phone, nowIso());
    audit(db, req.user.id, 'company.created', 'company', ins.lastId, { name, code });
    setFlash(db, req, msgFor(req)('{name} was added.', { name }));
    res.redirect(303, '/admin/policies');
  });

  r.post('/policies', requirePerm('policies', 'create'), (req, res) => {
    const companyId = id(req.body.company_id, { field: 'company' });
    const company = q.get(db, 'SELECT * FROM companies WHERE id = ?', companyId);
    if (!company) throw new HttpError(400, 'Choose the company the policy belongs to.');
    const policyNo = text(req.body.policy_no, { field: 'policy number', max: 40, min: 3 });
    if (q.get(db, 'SELECT id FROM policies WHERE policy_no = ?', policyNo)) {
      throw new HttpError(400, msgFor(req)('Policy number {no} is already used.', { no: policyNo }));
    }
    const name = text(req.body.name, { field: 'policy name', max: 120, min: 3 });
    const startDate = String(req.body.start_date || '').trim();
    const termMonths = Number(req.body.term_months || 12);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw new HttpError(400, 'Write the start date as YYYY-MM-DD.');
    if (!Number.isInteger(termMonths) || termMonths < 1 || termMonths > 60) throw new HttpError(400, 'The term must be between 1 and 60 months.');
    const end = new Date(`${startDate}T00:00:00Z`);
    end.setUTCMonth(end.getUTCMonth() + termMonths);
    end.setUTCDate(end.getUTCDate() - 1);
    const endDate = end.toISOString().slice(0, 10);
    const pool = req.body.pool ? parseAmountToPiasters(req.body.pool, { field: 'exception pool' }) : 0;
    const ins = q.run(db, `INSERT INTO policies
      (company_id, policy_no, name, start_date, end_date, term_months, auto_renew, status, pool_piasters, pool_used_piasters, notes, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?, 'active', ?, 0, ?, ?, ?, ?)`,
    companyId, policyNo, name, startDate, endDate, termMonths, req.body.auto_renew ? 1 : 0,
    pool, String(req.body.notes || '').trim().slice(0, 400) || null, req.user.id, nowIso(), nowIso());
    audit(db, req.user.id, 'policy.created', 'policy', ins.lastId, { policy_no: policyNo, company: company.name, endDate });
    setFlash(db, req, msgFor(req)('Policy {no} was created, valid until {end}.', { no: policyNo, end: endDate }));
    res.redirect(303, `/admin/policies/${ins.lastId}`);
  });

  r.get('/policies/:id', requirePerm('policies', 'view'), (req, res) => {
    const pid = id(req.params.id, { field: 'policy' });
    const policy = q.get(db, `SELECT p.*, c.name AS company_name FROM policies p
      JOIN companies c ON c.id = p.company_id WHERE p.id = ?`, pid);
    if (!policy) throw new HttpError(404, 'Policy not found.');
    const rules = q.all(db, `SELECT pc.*, s.name AS service_name, s.code AS service_code
      FROM policy_coverages pc LEFT JOIN services s ON s.id = pc.service_id
      WHERE pc.policy_id = ? ORDER BY pc.scope DESC, pc.category, s.name`, pid);
    const services = q.all(db, 'SELECT id, code, name, category FROM services WHERE active = 1 ORDER BY category, name');
    const categories = [...new Set(services.map((s) => s.category))].sort();
    const members = q.all(db, `SELECT id, full_name, email, gender, active, employee_no, subscriber_type, principal_employee_no
      FROM users WHERE policy_id = ? AND role = 'member'
      ORDER BY CASE subscriber_type WHEN 'employee' THEN 0 WHEN 'retiree' THEN 1 ELSE 2 END, full_name`, pid);
    const free = q.all(db, `SELECT id, full_name, email FROM users WHERE role = 'member' AND (policy_id IS NULL OR policy_id <> ?) ORDER BY full_name`, pid);
    res.render('admin/policy', {
      title: `Policy ${policy.policy_no}`, policy, rules, services, categories, members, free, SUBSCRIBER_TYPES,
    });
  });

  r.post('/policies/:id', requirePerm('policies', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'policy' });
    const policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', pid);
    if (!policy) throw new HttpError(404, 'Policy not found.');
    const status = oneOf(req.body.status, ['active', 'expired', 'suspended'], { field: 'status' });
    const pool = parseAmountToPiasters(req.body.pool, { field: 'exception pool' });
    const endDate = String(req.body.end_date || policy.end_date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) throw new HttpError(400, 'Write the end date as YYYY-MM-DD.');
    q.run(db, `UPDATE policies SET status = ?, pool_piasters = ?, end_date = ?, auto_renew = ?, updated_at = ? WHERE id = ?`,
      status, pool, endDate, req.body.auto_renew ? 1 : 0, nowIso(), pid);
    audit(db, req.user.id, 'policy.updated', 'policy', pid, { status, pool, endDate });
    setFlash(db, req, msgFor(req)('Policy {no} was updated.', { no: policy.policy_no }));
    res.redirect(303, `/admin/policies/${pid}`);
  });

  r.post('/policies/:id/coverage', requirePerm('policies', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'policy' });
    const policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', pid);
    if (!policy) throw new HttpError(404, 'Policy not found.');
    const scope = oneOf(req.body.scope, ['service', 'category'], { field: 'scope' });
    const coverage = oneOf(req.body.coverage, ['covered', 'excluded'], { field: 'coverage' });
    const note = String(req.body.note || '').trim().slice(0, 200) || null;
    let serviceId = null;
    let category = null;
    if (scope === 'service') {
      serviceId = id(req.body.service_id, { field: 'service' });
      if (!q.get(db, 'SELECT id FROM services WHERE id = ?', serviceId)) throw new HttpError(400, 'Choose a service.');
    } else {
      category = text(req.body.category, { field: 'category', max: 60, min: 2 });
    }
    const existing = q.get(db, `SELECT * FROM policy_coverages WHERE policy_id = ? AND scope = ?
      AND ${scope === 'service' ? 'service_id = ?' : 'category = ?'}`, pid, scope, scope === 'service' ? serviceId : category);
    if (existing) {
      q.run(db, 'UPDATE policy_coverages SET coverage = ?, note = ? WHERE id = ?', coverage, note, existing.id);
    } else {
      q.run(db, `INSERT INTO policy_coverages (policy_id, scope, service_id, category, coverage, note)
                 VALUES (?,?,?,?,?,?)`, pid, scope, serviceId, category, coverage, note);
    }
    audit(db, req.user.id, 'policy.coverage_set', 'policy', pid, { scope, serviceId, category, coverage });
    setFlash(db, req, msgFor(req)(
      coverage === 'covered' ? 'Rule saved: {scope} is covered.' : 'Rule saved: {scope} is not covered.',
      { scope: scope === 'service' ? msgFor(req)('service') : category },
    ));
    res.redirect(303, `/admin/policies/${pid}`);
  });

  r.post('/policies/:id/coverage/:ruleId/delete', requirePerm('policies', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'policy' });
    const ruleId = id(req.params.ruleId, { field: 'rule' });
    q.run(db, 'DELETE FROM policy_coverages WHERE id = ? AND policy_id = ?', ruleId, pid);
    setFlash(db, req, 'Rule removed.');
    res.redirect(303, `/admin/policies/${pid}`);
  });

  r.post('/policies/:id/members', requirePerm('policies', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'policy' });
    const memberId = id(req.body.member_id, { field: 'member' });
    const gender = req.body.gender ? oneOf(req.body.gender, ['male', 'female'], { field: 'gender' }) : null;
    const member = q.get(db, 'SELECT * FROM users WHERE id = ? AND role = ?', memberId, 'member');
    if (!member) throw new HttpError(404, 'Member not found.');
    const subscriberType = req.body.subscriber_type
      ? oneOf(req.body.subscriber_type, SUBSCRIBER_TYPES, { field: 'subscriber type' }) : null;
    const principal = String(req.body.principal_employee_no || '').trim().slice(0, 40) || null;
    q.run(db, `UPDATE users SET policy_id = ?, gender = COALESCE(?, gender),
                 subscriber_type = COALESCE(?, subscriber_type),
                 principal_employee_no = COALESCE(?, principal_employee_no) WHERE id = ?`,
    pid, gender, subscriberType, principal, memberId);
    audit(db, req.user.id, 'policy.member_linked', 'policy', pid, { memberId, gender, subscriberType, principal });
    setFlash(db, req, msgFor(req)('{name} was linked to this policy.', { name: member.full_name }));
    res.redirect(303, `/admin/policies/${pid}`);
  });

  // إنشاء مشترك جديد على الوثيقة بباسورد افتراضي (Member@2026)
  r.post('/policies/:id/members/new', requirePerm('policies', 'edit'), async (req, res) => {
    const pid = id(req.params.id, { field: 'policy' });
    const policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', pid);
    if (!policy) throw new HttpError(404, 'Policy not found.');
    const fullName = text(req.body.full_name, { field: 'member name', max: 120, min: 3 });
    const email = text(req.body.email, { field: 'email', max: 120, min: 5 }).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Write a valid email address.');
    if (q.get(db, 'SELECT id FROM users WHERE email = ?', email)) throw new HttpError(400, 'The email address is already in use.');
    const employeeNo = text(req.body.employee_no, { field: 'employee number', max: 40 }) || null;
    const gender = req.body.gender ? oneOf(req.body.gender, ['male', 'female'], { field: 'gender' }) : null;
    const subscriberType = req.body.subscriber_type
      ? oneOf(req.body.subscriber_type, SUBSCRIBER_TYPES, { field: 'subscriber type' }) : 'employee';
    const principal = String(req.body.principal_employee_no || '').trim().slice(0, 40) || null;
    if (needsPrincipal(subscriberType) && !principal) {
      throw new HttpError(400, 'A dependent must carry the principal employee number.');
    }
    if (!needsPrincipal(subscriberType) && principal) {
      throw new HttpError(400, 'Only a dependent carries a principal employee number.');
    }
    const password = 'Member@2026';
    const hash = await hashPassword(password);
    const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, policy_id, gender,
                           subscriber_type, principal_employee_no, locale, created_at)
                           VALUES (?,?,?,'member',?,?,?,?,?, 'ar', ?)`,
      email, hash, fullName, employeeNo, pid, gender, subscriberType, principal, nowIso());
    audit(db, req.user.id, 'member.created', 'user', ins.lastId,
      { email, policy_id: pid, subscriber_type: subscriberType, principal_employee_no: principal });
    setFlash(db, req, msgFor(req)('{name} was created on this policy. The default password is {password}.', { name: fullName, password }));
    res.redirect(303, `/admin/policies/${pid}`);
  });

  r.post('/policies/:id/members/:memberId/unlink', requirePerm('policies', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'policy' });
    const memberId = id(req.params.memberId, { field: 'member' });
    q.run(db, 'UPDATE users SET policy_id = NULL WHERE id = ? AND policy_id = ?', memberId, pid);
    setFlash(db, req, 'Member unlinked from this policy.');
    res.redirect(303, `/admin/policies/${pid}`);
  });

  // ===== Medical network =====
  r.get('/providers', requirePerm('network', 'view'), (req, res) => {
    ensureTiers(db);
    const tiers = tiersOf(db);
    // 50 ألف: مفيش تحميل كل المقدمين — بحث على السيرفر وحد أقصى 200 في الصفحة
    const term = String(req.query.q || '').trim().slice(0, 60);
    const limit = 200;
    const like = `%${term.toLowerCase()}%`;
    const where = term ? `WHERE (LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.city, '')) LIKE ? OR LOWER(p.type) LIKE ?)` : '';
    const params = term ? [like, like, like] : [];
    const totalProviders = Number(q.get(db, `SELECT COUNT(*) AS c FROM providers p ${where}`, ...params)?.c || 0);
    // تجميع مسبق لكل مقدم في استعلام واحد بدل أربع استعلامات فرعية لكل صف
    const providers = q.all(db, `SELECT p.*, parent.name AS parent_name,
        COALESCE(acc.accounts, 0) AS accounts,
        COALESCE(pr.prices, 0) AS prices,
        COALESCE(rq.requests, 0) AS requests,
        COALESCE(cl.claims, 0) AS claims
      FROM providers p
      LEFT JOIN providers parent ON parent.id = p.parent_id
      LEFT JOIN (SELECT provider_id, COUNT(*) AS accounts FROM users WHERE provider_id IS NOT NULL GROUP BY provider_id) acc ON acc.provider_id = p.id
      LEFT JOIN (SELECT provider_id, COUNT(*) AS prices FROM price_list_items WHERE active = 1 GROUP BY provider_id) pr ON pr.provider_id = p.id
      LEFT JOIN (SELECT provider_id, COUNT(*) AS requests FROM approval_requests GROUP BY provider_id) rq ON rq.provider_id = p.id
      LEFT JOIN (SELECT provider_id, COUNT(*) AS claims FROM claims GROUP BY provider_id) cl ON cl.provider_id = p.id
      ${where}
      ORDER BY p.active DESC, ${PROVIDER_ORDER.replace(/type/g, 'p.type')}, p.name LIMIT ?`, ...params, limit);
    const accounts = q.all(db, `SELECT u.id, u.full_name, u.email, u.active, u.provider_id, p.name AS provider_name
                                FROM users u JOIN providers p ON p.id = u.provider_id
                                WHERE u.role = 'provider' ORDER BY p.name`);
    const parents = q.all(db, `SELECT * FROM providers WHERE active = 1 AND type IN (${PARENT_TYPES.map(() => '?').join(',')}) ORDER BY name LIMIT 500`, ...PARENT_TYPES);
    res.render('admin/providers', {
      title: 'Network providers',
      providers, accounts, parents, tiers, term, totalProviders, limit,
      truncated: totalProviders > providers.length,
      PROVIDER_TYPES, PARENT_TYPES,
      specialties: q.all(db, 'SELECT * FROM specialties WHERE active = 1 ORDER BY name'),
    });
  });

  r.post('/providers', requirePerm('network', 'create'), (req, res) => {
    const name = text(req.body.name, { field: 'provider name', max: 120, min: 3 });
    const type = oneOf(req.body.type, Object.keys(PROVIDER_TYPES), { field: 'type' });
    const city = String(req.body.city || '').trim().slice(0, 60) || null;
    let specialty = String(req.body.specialty || '').trim().slice(0, 80) || null;
    const specialtyId = req.body.specialty_id ? id(req.body.specialty_id, { field: 'specialty' }) : null;
    const specialtyRow = specialtyId
      ? q.get(db, 'SELECT * FROM specialties WHERE id = ? AND active = 1', specialtyId) : null;
    if (specialtyRow) specialty = specialtyRow.name;
    const phone = String(req.body.phone || '').trim().slice(0, 30) || null;
    let parentId = null;
    if (type === 'doctor') {
      parentId = id(req.body.parent_id, { field: 'parent hospital/clinic' });
      const parent = q.get(db, `SELECT * FROM providers WHERE id = ? AND type IN (${PARENT_TYPES.map(() => '?').join(',')})`, parentId, ...PARENT_TYPES);
      if (!parent) throw new HttpError(400, 'A doctor must belong to a hospital or clinic in the network.');
      if (!specialty) throw new HttpError(400, 'Choose the doctor specialty.');
    }
    // فئة مقدم الخدمة بتتحدد من الشبكة وقت الإنشاء حسب مستوى خدمته
    ensureTiers(db);
    const tierCodes = tiersOf(db).map((row) => row.code);
    const tier = oneOf(req.body.tier || 'silver', tierCodes, { field: 'provider tier' });
    const ins = q.run(db, `INSERT INTO providers (name, type, city, parent_id, specialty, specialty_id, phone, created_at, settlement_days, tier) VALUES (?,?,?,?,?,?,?,?,?,?)`, name, type, city, parentId, specialty, specialtyRow ? specialtyRow.id : null, phone, nowIso(), settlementDays, tier);
    audit(db, req.user.id, 'provider.created', 'provider', ins.lastId, { name, type, parentId, tier });
    setFlash(db, req, msgFor(req)('{name} added to the medical network.', { name }));
    res.redirect(303, `/admin/prices?provider=${ins.lastId}`);
  });

  r.post('/providers/:id/toggle', requirePerm('network', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'provider' });
    const p = q.get(db, 'SELECT * FROM providers WHERE id = ?', pid);
    if (!p) throw new HttpError(404, 'Provider not found.');
    q.run(db, 'UPDATE providers SET active = ? WHERE id = ?', p.active ? 0 : 1, pid);
    audit(db, req.user.id, p.active ? 'provider.disabled' : 'provider.enabled', 'provider', pid, null);
    setFlash(db, req, p.active
      ? msgFor(req)('{name} deactivated.', { name: p.name })
      : msgFor(req)('{name} activated.', { name: p.name }));
    res.redirect(303, '/admin/providers');
  });

  // Create a provider sign-in account from the network screen
  r.post('/providers/:id/account', requirePerm('network', 'edit'), async (req, res) => {
    const pid = id(req.params.id, { field: 'provider' });
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', pid);
    if (!provider) throw new HttpError(404, 'Provider not found.');
    const fullName = text(req.body.full_name, { field: 'name', max: 120, min: 3 });
    const mail = emailV(req.body.email);
    const pass = passwordV(req.body.password);
    if (q.get(db, 'SELECT id FROM users WHERE email = ?', mail)) throw new HttpError(409, 'The email address is already in use.');
    const hash = await hashPassword(pass);
    const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, provider_id, created_at)
                           VALUES (?,?,?,'provider',?,?)`, mail, hash, fullName, pid, nowIso());
    audit(db, req.user.id, 'provider.account_created', 'user', ins.lastId, { email: mail, providerId: pid });
    setFlash(db, req, msgFor(req)('Sign-in account created for {name} ({mail}).', { name: provider.name, mail }));
    res.redirect(303, '/admin/providers');
  });

  // ===== Price lists =====

  // ===== الشبكة والأسعار: خدمة واحدة × كل مقدم خدمة بيقدر يعملها =====
  // بيعرض سعر العقد وسعر مقدم الخدمة (لو له سعر خاص) والسعر الفعلي اللي بيتحاسب عليه.
  r.get('/network', requirePerm('network', 'view'), (req, res) => {
    // أسعار مقدمي الخدمة التانيين تخص الإدارة، مش متاحة لحساب مقدم خدمة
    if (req.user.role !== 'admin') throw new HttpError(403, 'Network pricing is available to the administration.');
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    if (!services.length) {
      return res.render('admin/network', { title: 'Network and pricing', services, service: null, rows: [], categories: [] });
    }
    const wanted = Number(req.query.service);
    const service = services.find((x) => Number(x.id) === wanted) || services[0];
    const types = performerTypesFor(service.category);
    const providers = types.length
      ? q.all(db, `SELECT * FROM providers WHERE active = 1 AND type IN (${types.map(() => '?').join(',')}) ORDER BY type, name`, ...types)
      : [];
    const rows = providers.map((provider) => {
      const eff = effectivePrice(db, provider.id, service.id, service.contract_price_piasters);
      const price = Number(eff.price);
      const estimate = computeClaim({
        invoicePiasters: price,
        contractPricePiasters: price,
        patientShareBps: service.patient_share_bps,
        patientShareCapPiasters: service.patient_share_cap_piasters,
        adminFeeBps: service.admin_fee_bps,
      });
      return {
        provider, price, source: eff.source, item: eff.item,
        diff: price - Number(service.contract_price_piasters),
        patientShare: estimate.patientShare,
        netPayable: estimate.netPayable,
      };
    });
    const categories = [...new Set(services.map((x) => x.category))];
    res.render('admin/network', {
      title: 'Network and pricing', services, service, rows, categories, formatEGP,
      PROVIDER_TYPES, performerTypesFor,
    });
  });

  r.get('/prices', requirePerm('prices', 'view'), (req, res) => {
    const providers = q.all(db, `SELECT * FROM providers ORDER BY active DESC, ${PROVIDER_ORDER}, name LIMIT 500`);
    if (!providers.length) {
      return res.render('admin/prices', { title: 'Price lists', providers, provider: null, rows: [], PROVIDER_TYPES });
    }
    const wanted = Number(req.query.provider);
    const provider = providers.find((p) => Number(p.id) === wanted) || providers[0];
    const parent = provider.parent_id ? providers.find((p) => Number(p.id) === Number(provider.parent_id)) : null;
    const rows = priceListFor(db, provider.id);
    res.render('admin/prices', {
      title: 'Price lists',
      providers, provider, parent, rows,
      PROVIDER_TYPES,
      networkBrief: providerNetworkBrief(db, provider.id),
      saved: String(req.query.saved || ''),
    });
  });

  r.post('/prices', requirePerm('prices', 'create'), (req, res) => {
    const providerId = id(req.body.provider_id, { field: 'provider' });
    const serviceId = id(req.body.service_id, { field: 'service' });
    const price = parseAmountToPiasters(req.body.price);
    if (!price) throw new HttpError(400, 'The price is not valid (for example 1200 or 1200.50).');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ?', providerId);
    if (!provider) throw new HttpError(404, 'Provider not found.');
    const service = q.get(db, 'SELECT * FROM services WHERE id = ?', serviceId);
    if (!service) throw new HttpError(404, 'Service not found.');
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
    setFlash(db, req, msgFor(req)('Price of "{service}" at {provider} updated.', { service: service.name, provider: provider.name }));
    res.redirect(303, `/admin/prices?provider=${providerId}`);
  });

  r.post('/prices/:id/delete', requirePerm('prices', 'edit'), (req, res) => {
    const itemId = id(req.params.id, { field: 'price entry' });
    const item = q.get(db, 'SELECT * FROM price_list_items WHERE id = ?', itemId);
    if (!item) throw new HttpError(404, 'Price entry not found.');
    q.run(db, 'DELETE FROM price_list_items WHERE id = ?', itemId);
    audit(db, req.user.id, 'price.removed', 'provider', item.provider_id, { serviceId: item.service_id });
    setFlash(db, req, 'The provider price was removed and the service is back at the general contract price.');
    res.redirect(303, `/admin/prices?provider=${item.provider_id}`);
  });

  // ===== Services =====
  // ===== قواعد الموافقة على الخدمة =====
  r.post('/services/:id/approval', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'service' });
    const service = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!service) throw new HttpError(404, 'Service not found.');
    const mode = oneOf(req.body.approval_mode, APPROVAL_MODES, { field: 'approval mode' });
    const repeat = req.body.repeat_rule === 'escalate' ? 'escalate' : 'off';
    q.run(db, 'UPDATE services SET approval_mode = ?, repeat_rule = ?, updated_at = ? WHERE id = ?',
      mode, repeat, nowIso(), sid);
    audit(db, req.user.id, 'service.approval_rule', 'service', sid, { mode, repeat });
    setFlash(db, req, msgFor(req)('Approval rule for {service} updated.', { service: service.name }));
    res.redirect(303, '/admin/services');
  });

  r.post('/services/:id/diagnoses', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'service' });
    const service = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!service) throw new HttpError(404, 'Service not found.');
    const code = String(req.body.code || '').trim().toUpperCase().slice(0, 12);
    if (!/^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/.test(code)) throw new HttpError(400, 'Write a valid ICD-10 code.');
    const mode = req.body.mode === 'review' ? 'review' : 'allow';
    q.run(db, `INSERT INTO service_diagnoses (service_id, code, mode, created_at) VALUES (?,?,?,?)
               ON CONFLICT (service_id, code) DO UPDATE SET mode = excluded.mode`, sid, code, mode, nowIso());
    audit(db, req.user.id, 'service.diagnosis_linked', 'service', sid, { code, mode });
    setFlash(db, req, msgFor(req)('Diagnosis {code} linked to {service}.', { code, service: service.name }));
    res.redirect(303, '/admin/services');
  });

  r.post('/services/:id/diagnoses/:code/delete', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'service' });
    const code = String(req.params.code || '').trim().toUpperCase();
    q.run(db, 'DELETE FROM service_diagnoses WHERE service_id = ? AND code = ?', sid, code);
    setFlash(db, req, msgFor(req)('Diagnosis {code} unlinked.', { code }));
    res.redirect(303, '/admin/services');
  });

  r.get('/services', requirePerm('catalog', 'view'), (req, res) => {
    const services = q.all(db, `SELECT s.*, (SELECT COUNT(*) FROM price_list_items pl WHERE pl.service_id = s.id AND pl.active = 1) AS providers_count
                                FROM services s ORDER BY s.active DESC, s.category, s.name`);
    // ربط التشخيصات لكل خدمة عشان يظهر في الجدول
    const bindings = {};
    for (const s of services) bindings[s.id] = diagnosesForService(db, s.id);
    res.render('admin/services', { title: 'Services and contract prices', services, bindings, APPROVAL_MODES, APPROVAL_LABEL_KEY });
  });

  r.post('/services', requirePerm('catalog', 'create'), (req, res) => {
    const code = text(req.body.code, { field: 'service code', max: 20, min: 2 }).toUpperCase();
    if (!/^[A-Z0-9-]+$/.test(code)) throw new HttpError(400, 'The service code may only contain letters, digits and dashes.');
    const name = text(req.body.name, { field: 'service name', max: 120, min: 3 });
    const category = text(req.body.category, { field: 'category', max: 60, min: 2 });
    const price = parseAmountToPiasters(req.body.contract_price);
    if (!price) throw new HttpError(400, 'The contract price is not valid.');
    const shareBps = parsePercentToBps(req.body.patient_share_pct);
    if (shareBps === null) throw new HttpError(400, 'The patient share must be a number from 0 to 100.');
    const adminBps = parsePercentToBps(req.body.admin_fee_pct);
    if (adminBps === null) throw new HttpError(400, 'The admin fee rate must be a number from 0 to 100.');
    const capRaw = String(req.body.patient_share_cap || '').trim();
    const cap = capRaw ? parseAmountToPiasters(capRaw) : null;
    if (capRaw && !cap) throw new HttpError(400, 'The share cap is not valid (leave it empty if there is no cap).');
    if (q.get(db, 'SELECT id FROM services WHERE code = ?', code)) throw new HttpError(409, 'The service code is already in use.');

    const description = String(req.body.description || '').trim().slice(0, 300) || null;
    const unit = String(req.body.unit || '').trim().slice(0, 40) || null;
    const requiresPreapproval = String(req.body.requires_preapproval || '1') === '0' ? 0 : 1;
    const limitRaw = String(req.body.annual_limit_count || '').trim();
    let annualLimit = null;
    if (limitRaw) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n <= 0 || n > 365) throw new HttpError(400, 'The annual limit must be a whole number from 1 to 365 (leave it empty if there is no limit).');
      annualLimit = n;
    }

    const ins = q.run(db, `INSERT INTO services
      (code, name, category, description, unit, requires_preapproval, annual_limit_count,
       contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    code, name, category, description, unit, requiresPreapproval, annualLimit, price, shareBps, cap, adminBps);
    audit(db, req.user.id, 'service.created', 'service', ins.lastId, { code, name, price, shareBps, cap, adminBps });
    setFlash(db, req, msgFor(req)('Service {name} added.', { name }));
    res.redirect(303, '/admin/services');
  });

  // Edit catalog data (description/unit/pre-approval/annual limit)
  r.post('/services/:id/catalog', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'service' });
    const service = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!service) throw new HttpError(404, 'Service not found.');
    const description = String(req.body.description || '').trim().slice(0, 300) || null;
    const unit = String(req.body.unit || '').trim().slice(0, 40) || null;
    const requiresPreapproval = String(req.body.requires_preapproval || '') === '1' ? 1 : 0;
    const limitRaw = String(req.body.annual_limit_count || '').trim();
    let annualLimit = null;
    if (limitRaw) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n <= 0 || n > 365) throw new HttpError(400, 'The annual limit must be a whole number from 1 to 365 (leave it empty if there is no limit).');
      annualLimit = n;
    }
    q.run(db, `UPDATE services SET description = ?, unit = ?, requires_preapproval = ?, annual_limit_count = ? WHERE id = ?`,
      description, unit, requiresPreapproval, annualLimit, sid);
    audit(db, req.user.id, 'service.catalog_updated', 'service', sid, { description, unit, requiresPreapproval, annualLimit });
    setFlash(db, req, msgFor(req)('Catalog entry "{service}" updated.', { service: service.name }));
    res.redirect(303, '/admin/services');
  });

  r.post('/services/:id/toggle', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'service' });
    const s = q.get(db, 'SELECT * FROM services WHERE id = ?', sid);
    if (!s) throw new HttpError(404, 'Service not found.');
    q.run(db, 'UPDATE services SET active = ? WHERE id = ?', s.active ? 0 : 1, sid);
    audit(db, req.user.id, s.active ? 'service.disabled' : 'service.enabled', 'service', sid, null);
    setFlash(db, req, s.active
      ? msgFor(req)('Service {name} deactivated.', { name: s.name })
      : msgFor(req)('Service {name} activated.', { name: s.name }));
    res.redirect(303, '/admin/services');
  });

  // ===== Audit log =====
  r.get('/audit', requirePerm('reports', 'view'), (req, res) => {
    const events = q.all(db, `SELECT a.*, u.full_name AS actor_name FROM audit_events a
                              LEFT JOIN users u ON u.id = a.actor_id
                              ORDER BY a.id DESC LIMIT 200`);
    res.render('admin/audit', { title: 'Audit log (simplified)', events });
  });

  // ===== تغيير سعر خدمة: الشبكة الطبية بس =====
  // الشبكة بتغيّر السعر مباشرة (مفيش موافقة)، والتغيير مش بأثر رجعي:
  // الطلبات القائمة بتحتفظ بالسعر اللي اتفتحت بيه، والطلبات الجديدة بس بتاخد السعر الجديد.
  const priceLogRows = () => q.all(db, `SELECT l.*, s.code AS service_code, s.name AS service_name,
                                              p.name AS provider_name, u.full_name AS changed_by_name
                                       FROM price_change_log l
                                       JOIN services s ON s.id = l.service_id
                                       LEFT JOIN providers p ON p.id = l.provider_id
                                       LEFT JOIN users u ON u.id = l.changed_by
                                       ORDER BY l.id DESC LIMIT 100`);

  r.get('/price-adjustments', requirePerm('prices', 'view'), (req, res) => {
    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    res.render('admin/price-adjustments', {
      title: 'Service prices', rows: priceLogRows(), services, form: {}, error: null,
    });
  });

  r.post('/price-adjustments', requirePerm('prices', 'edit'), (req, res) => {
    const render = (error) => res.status(400).render('admin/price-adjustments', {
      title: 'Service prices',
      rows: priceLogRows(),
      services: q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name'),
      form: req.body, error,
    });
    let service;
    let newPiasters;
    let providerId = null;
    try {
      const serviceId = id(req.body.service_id, { field: 'service' });
      service = q.get(db, 'SELECT * FROM services WHERE id = ?', serviceId);
      if (!service) throw new HttpError(404, 'Service not found.');
      newPiasters = parseAmountToPiasters(req.body.new_price, { field: 'new price' });
      if (!newPiasters) throw new HttpError(400, 'The new price is not valid.');
      if (req.body.provider_id) providerId = id(req.body.provider_id, { field: 'provider' });
    } catch (err) {
      return render(err.message);
    }

    const oldPiasters = providerId
      ? Number((q.get(db, 'SELECT * FROM price_list_items WHERE provider_id = ? AND service_id = ? AND active = 1', providerId, service.id) || {}).price_piasters
        || service.contract_price_piasters || 0)
      : Number(service.contract_price_piasters || 0);

    tx(db, () => {
      if (providerId) {
        // سعر خاص بمقدم خدمة
        const existing = q.get(db, 'SELECT * FROM price_list_items WHERE provider_id = ? AND service_id = ?', providerId, service.id);
        if (existing) {
          q.run(db, 'UPDATE price_list_items SET price_piasters = ?, active = 1 WHERE id = ?', newPiasters, existing.id);
        } else {
          q.run(db, `INSERT INTO price_list_items (provider_id, service_id, price_piasters, active, created_at)
                     VALUES (?,?,?,1,?)`, providerId, service.id, newPiasters, nowIso());
        }
      } else {
        q.run(db, 'UPDATE services SET contract_price_piasters = ? WHERE id = ?', newPiasters, service.id);
      }
      q.run(db, `INSERT INTO price_change_log (service_id, provider_id, old_piasters, new_piasters, note, changed_by, changed_at)
                 VALUES (?,?,?,?,?,?,?)`,
      service.id, providerId, oldPiasters, newPiasters,
      String(req.body.note || '').trim().slice(0, 300) || null, req.user.id, nowIso());
      audit(db, req.user.id, 'price.changed', 'service', service.id, { old: oldPiasters, next: newPiasters, provider_id: providerId });
    });
    setFlash(db, req, 'The price is updated. New requests use it; existing requests keep their price.');
    res.redirect('/admin/price-adjustments');
  });

  // ===== رصيد المشتركين: كل حركة على الرصيد (تقديري / استرداد) =====
  r.get('/ledger', requirePerm('reports', 'view'), (req, res) => {
    const entries = q.all(db, `SELECT l.*, u.full_name AS member_name, u.employee_no,
                                      ar.request_no, ar.service_code, s.name AS service_name
                               FROM member_ledger l
                               JOIN users u ON u.id = l.member_id
                               LEFT JOIN approval_requests ar ON ar.id = l.approval_request_id
                               LEFT JOIN services s ON s.id = ar.service_id
                               ORDER BY l.id DESC LIMIT 200`);
    const balances = q.all(db, `SELECT u.id, u.full_name, u.employee_no,
                                       COALESCE(SUM(l.amount_piasters), 0) AS held,
                                       COUNT(l.id) AS entries
                                FROM users u JOIN member_ledger l ON l.member_id = u.id
                                GROUP BY u.id, u.full_name, u.employee_no
                                ORDER BY held DESC LIMIT 50`);
    res.render('admin/ledger', { title: 'Member balances', entries, balances });
  });

  // ===== Assistant conversation log (assistant to assistant) =====
  r.get('/assistant-log', requirePerm('reports', 'view'), (req, res) => {
    const status = String(req.query.status || '').trim();
    const exchanges = listExchanges(db, { status, limit: 300 });
    const stats = q.get(db, `SELECT
        (SELECT COUNT(*) FROM assistant_exchanges) AS total,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE status = 'pending') AS pending,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE status = 'answered') AS answered,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE status = 'refused') AS refused,
        (SELECT COUNT(*) FROM assistant_exchanges WHERE prescribed_service_id IS NOT NULL) AS prescribed`);
    res.render('admin/assistant-log', { title: 'Assistant transcripts', exchanges, status, stats, engine: engineName() });
  });

  return r;
}
