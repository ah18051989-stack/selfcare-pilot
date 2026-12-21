// برامج الوثيقة: الوثيقة فيها برنامج أو أكتر، وكل برنامج له حد أقصى وحدود فرعية ونسب تحمّل لكل فئة.
// كل ده بيانات بتتظبط من شاشة الشبكة، مش أرقام ثابتة في الكود.
import express from 'express';
import { q } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { id, text, oneOf, HttpError } from '../lib/validate.js';
import { parseAmountToPiasters } from '../lib/money.js';
import { ensureTiers, tiersOf } from '../lib/provider-tiers.js';

export const PROGRAM_CATEGORIES = {
  dental: { labelAr: 'أسنان', labelEn: 'Dental' },
  optical: { labelAr: 'بصريات ونظارات', labelEn: 'Optical / glasses' },
  pregnancy_delivery: { labelAr: 'حمل وولادة', labelEn: 'Pregnancy and delivery' },
  drugs: { labelAr: 'أدوية', labelEn: 'Drugs' },
  radiology: { labelAr: 'أشعة', labelEn: 'Radiology' },
  labs: { labelAr: 'تحاليل', labelEn: 'Labs' },
  operations: { labelAr: 'عمليات', labelEn: 'Operations' },
  hospitalization: { labelAr: 'إقامة بالمستشفى', labelEn: 'Hospitalization' },
  chronic_drugs: { labelAr: 'أدوية الأمراض المزمنة', labelEn: 'Chronic drugs' },
  consultation: { labelAr: 'عيادات خارجية', labelEn: 'Outpatient consultation' },
  physiotherapy: { labelAr: 'علاج طبيعي', labelEn: 'Physiotherapy' },
};

const pctToBps = (value) => {
  const n = Number(String(value == null ? '' : value).replace('%', '').trim());
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 100);
};

export default function programRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requirePerm('policies', 'view'));

  const loadProgram = (pid) => {
    const row = q.get(db, `SELECT pp.*, p.policy_no, p.name AS policy_name, c.name AS company_name
                           FROM policy_programs pp JOIN policies p ON p.id = pp.policy_id
                           JOIN companies c ON c.id = p.company_id WHERE pp.id = ?`, pid);
    if (!row) throw new HttpError(404, 'Program not found.');
    return row;
  };

  const limitsOf = (programId) => {
    const rows = q.all(db, 'SELECT * FROM program_limits WHERE program_id = ?', programId);
    const byCategory = {};
    rows.forEach((row) => { byCategory[row.category] = row; });
    return byCategory;
  };

  // ===== الشاشة: اختيار الوثيقة، برامجها، وحدود كل برنامج =====
  r.get('/', (req, res) => {
    const policies = q.all(db, `SELECT p.id, p.policy_no, p.name, p.start_date, p.end_date, c.name AS company_name,
        (SELECT COUNT(*) FROM policy_programs pp WHERE pp.policy_id = p.id) AS programs
      FROM policies p JOIN companies c ON c.id = p.company_id ORDER BY p.id DESC`);
    // الشاشة بتفتح على الوثيقة اللي عليها برامج فعلاً، وإلا أول وثيقة
    const withPrograms = policies.find((row) => Number(row.programs) > 0);
    const policyId = Number(req.query.policy) || (withPrograms ? Number(withPrograms.id) : (policies[0] ? Number(policies[0].id) : null));
    const policy = policyId ? q.get(db, `SELECT p.*, c.name AS company_name FROM policies p JOIN companies c ON c.id = p.company_id WHERE p.id = ?`, policyId) : null;
    const programs = policy
      ? q.all(db, 'SELECT * FROM policy_programs WHERE policy_id = ? ORDER BY id', policy.id).map((row) => ({ ...row, limits: limitsOf(row.id) }))
      : [];
    ensureTiers(db);
    const tiers = tiersOf(db);
    // 50 ألف: مشتركي الوثيقة بيتعرضوا بالبحث والصفحات، مش كلهم مرة واحدة
    const term = String(req.query.q || '').trim().slice(0, 60);
    const like = `%${term.toLowerCase()}%`;
    const memberWhere = term ? ` AND (LOWER(u.full_name) LIKE ? OR LOWER(u.email) LIKE ? OR LOWER(COALESCE(u.employee_no, '')) LIKE ?)` : '';
    const memberParams = term ? [like, like, like] : [];
    const totalMembers = policy
      ? Number(q.get(db, `SELECT COUNT(*) AS c FROM users u WHERE u.role = 'member' AND u.policy_id = ?${memberWhere}`, policy.id, ...memberParams)?.c || 0)
      : 0;
    const members = policy
      ? q.all(db, `SELECT u.id, u.full_name, u.email, u.employee_no, u.program_id
                   FROM users u WHERE u.role = 'member' AND u.policy_id = ?${memberWhere} ORDER BY u.full_name LIMIT 200`, policy.id, ...memberParams)
      : [];
    const unassigned = policy
      ? q.all(db, `SELECT u.id, u.full_name, u.email FROM users u WHERE u.role = 'member' AND u.policy_id IS NULL ORDER BY u.full_name LIMIT 200`)
      : [];
    res.render('admin/programs', {
      title: 'Policy programs', policies, policy, programs, members, unassigned,
      memberTerm: term, totalMembers, membersTruncated: totalMembers > members.length,
      categories: PROGRAM_CATEGORIES, tiers, openProgram: Number(req.query.program) || null,
      canEdit: true,
    });
  });

  // ===== وعاء الاستثناءات على الوثيقة: مبلغ بيتصرف منه الاستثناء فوق حدود البرنامج =====
  r.post('/pool', requirePerm('policies', 'edit'), (req, res) => {
    const policyId = id(req.body.policy_id, { field: 'policy' });
    const policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', policyId);
    if (!policy) throw new HttpError(404, 'Policy not found.');
    const amount = parseAmountToPiasters(req.body.pool);
    if (amount == null || amount < 0) throw new HttpError(400, 'The exceptions pool amount is not valid.');
    q.run(db, 'UPDATE policies SET pool_piasters = ?, updated_at = ? WHERE id = ?', amount, nowIso(), policyId);
    audit(db, req.user.id, 'policy.pool_updated', 'policy', policyId, { pool: amount });
    setFlash(db, req, `وعاء الاستثناءات على ${policy.policy_no} بقى ${(amount / 100).toFixed(2)} EGP.`);
    res.redirect(303, `/programs?policy=${policyId}`);
  });

  // ===== البرنامج العلاجي للمشترك: بيتختار من شاشة الوثيقة، وحدود البرنامج هي حدوده =====
  r.post('/members/:id/program', requirePerm('policies', 'edit'), (req, res) => {
    const uid = id(req.params.id, { field: 'member' });
    const member = q.get(db, 'SELECT * FROM users WHERE id = ? AND role = ?', uid, 'member');
    if (!member) throw new HttpError(404, 'Member not found.');
    const programId = id(req.body.program_id, { field: 'program' });
    const program = q.get(db, 'SELECT * FROM policy_programs WHERE id = ?', programId);
    if (!program) throw new HttpError(404, 'Program not found.');
    // المشترك لازم يتبع وثيقة، والبرنامج لازم يكون من برامج نفس الوثيقة
    const policyId = Number(req.body.policy_id) || Number(member.policy_id);
    if (!policyId) throw new HttpError(400, 'A member must belong to a policy before a program is chosen.');
    if (Number(program.policy_id) !== Number(policyId)) {
      throw new HttpError(409, 'The chosen program does not belong to the member policy.');
    }
    q.run(db, 'UPDATE users SET policy_id = ?, program_id = ? WHERE id = ?', policyId, programId, uid);
    audit(db, req.user.id, 'member.program_set', 'user', uid, { policy_id: policyId, program_id: programId });
    setFlash(db, req, `برنامج ${member.full_name} بقى ${program.name_ar || program.name}.`);
    res.redirect(303, `/programs?policy=${policyId}`);
  });

  // برنامج جديد جوه الوثيقة
  r.post('/', requirePerm('policies', 'edit'), (req, res) => {
    const policyId = id(req.body.policy_id, { field: 'policy' });
    const policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', policyId);
    if (!policy) throw new HttpError(404, 'Policy not found.');
    const name = text(req.body.name, { field: 'program name', max: 120 });
    const nameAr = String(req.body.name_ar || '').trim().slice(0, 120) || null;
    const max = parseAmountToPiasters(req.body.annual_max);
    if (max == null || max < 0) throw new HttpError(400, 'The program coverage maximum is not valid.');
    const note = String(req.body.note || '').trim().slice(0, 300) || null;
    ensureTiers(db);
    const tierCodesNew = tiersOf(db).map((row) => row.code);
    const tierCeilingNew = req.body.tier_ceiling ? oneOf(req.body.tier_ceiling, tierCodesNew, { field: 'tier ceiling' }) : null;
    const ins = q.run(db, `INSERT INTO policy_programs (policy_id, name, name_ar, annual_max_piasters, note, active, tier_ceiling, created_at, updated_at)
                           VALUES (?,?,?,?,?,1,?,?,?)`, policyId, name, nameAr, max, note, tierCeilingNew, nowIso(), nowIso());
    audit(db, req.user.id, 'policy_program.created', 'policy_program', ins.lastId, { policy_no: policy.policy_no, name });
    setFlash(db, req, `البرنامج ${name} اتضاف على الوثيقة ${policy.policy_no}.`);
    res.redirect(303, `/programs?policy=${policyId}&program=${ins.lastId}`);
  });

  // تعديل بيانات البرنامج
  r.post('/:id', requirePerm('policies', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'program' });
    const program = loadProgram(pid);
    const name = text(req.body.name, { field: 'program name', max: 120 });
    const nameAr = String(req.body.name_ar || '').trim().slice(0, 120) || null;
    const max = parseAmountToPiasters(req.body.annual_max);
    if (max == null || max < 0) throw new HttpError(400, 'The program coverage maximum is not valid.');
    const active = req.body.active === '0' ? 0 : 1;
    // سقف الفئة: البرنامج بيغطي المقدمين لحد الفئة دي وخلاص
    ensureTiers(db);
    const tierCodes = tiersOf(db).map((row) => row.code);
    const tierCeiling = req.body.tier_ceiling ? oneOf(req.body.tier_ceiling, tierCodes, { field: 'tier ceiling' }) : null;
    q.run(db, 'UPDATE policy_programs SET name = ?, name_ar = ?, annual_max_piasters = ?, note = ?, active = ?, tier_ceiling = ?, updated_at = ? WHERE id = ?',
      name, nameAr, max, String(req.body.note || '').trim().slice(0, 300) || null, active, tierCeiling, nowIso(), pid);
    audit(db, req.user.id, 'policy_program.updated', 'policy_program', pid, { name });
    setFlash(db, req, `بيانات البرنامج ${name} اتحدّثت.`);
    res.redirect(303, `/programs?policy=${program.policy_id}&program=${pid}`);
  });

  // حد فرعي أو نسبة تحمّل لفئة: بيتحفظ أو يتعدل
  r.post('/:id/limits', requirePerm('policies', 'edit'), (req, res) => {
    const pid = id(req.params.id, { field: 'program' });
    const program = loadProgram(pid);
    const category = oneOf(req.body.category, Object.keys(PROGRAM_CATEGORIES), { field: 'category' });
    const subLimit = parseAmountToPiasters(req.body.sub_limit || '0');
    if (subLimit == null || subLimit < 0) throw new HttpError(400, 'The sub-limit is not valid.');
    const bps = pctToBps(req.body.copay_pct);
    if (bps == null) throw new HttpError(400, 'The co-pay percentage is not valid.');
    const existing = q.get(db, 'SELECT * FROM program_limits WHERE program_id = ? AND category = ?', pid, category);
    if (existing) {
      q.run(db, 'UPDATE program_limits SET sub_limit_piasters = ?, copay_bps = ?, updated_at = ? WHERE id = ?', subLimit, bps, nowIso(), existing.id);
    } else {
      q.run(db, `INSERT INTO program_limits (program_id, category, sub_limit_piasters, copay_bps, created_at, updated_at)
                 VALUES (?,?,?,?,?,?)`, pid, category, subLimit, bps, nowIso(), nowIso());
    }
    audit(db, req.user.id, 'program_limit.saved', 'policy_program', pid, { category, sub_limit: subLimit, copay_bps: bps });
    setFlash(db, req, `حد ${PROGRAM_CATEGORIES[category].labelAr} اتظبط على برنامج ${program.name}.`);
    res.redirect(303, `/programs?policy=${program.policy_id}&program=${pid}`);
  });

  return r;
}
