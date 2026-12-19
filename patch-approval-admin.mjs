import fs from 'node:fs';

// 1) مسارات: قاعدة الموافقة + ربط التشخيصات لكل خدمة
const ap = '/workspace/sc5/src/routes/admin.js';
let a = fs.readFileSync(ap, 'utf8');
if (!a.includes("services/:id/approval")) {
  const route = `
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
    setFlash(db, req, msgFor(req)('Approval rule for "{service}" updated.', { service: service.name }));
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
    setFlash(db, req, msgFor(req)('Diagnosis {code} linked to "{service}".', { code, service: service.name }));
    res.redirect(303, '/admin/services');
  });

  r.post('/services/:id/diagnoses/:code/delete', requirePerm('catalog', 'edit'), (req, res) => {
    const sid = id(req.params.id, { field: 'service' });
    const code = String(req.params.code || '').trim().toUpperCase();
    q.run(db, 'DELETE FROM service_diagnoses WHERE service_id = ? AND code = ?', sid, code);
    setFlash(db, req, msgFor(req)('Diagnosis {code} unlinked.', { code }));
    res.redirect(303, '/admin/services');
  });

  r.get('/services', requirePerm('catalog', 'view'), (req, res) => {`;
  a = a.replace("  r.get('/services', requirePerm('catalog', 'view'), (req, res) => {", route, 1);
  a = a.replace("import { performerTypesFor } from '../lib/perform.js';",
    "import { performerTypesFor } from '../lib/perform.js';\nimport { APPROVAL_MODES, APPROVAL_LABEL_KEY, diagnosesForService } from '../lib/approval-rules.js';");
  fs.writeFileSync(ap, a);
}
console.log('admin routes:', a.includes('services/:id/approval'));

// 2) قائمة الخدمات بقت بتمرر قواعد الموافقة والتشخيصات
if (!a.includes('approvalRulesOf')) {
  a = a.replace(`  r.get('/services', requirePerm('catalog', 'view'), (req, res) => {`,
    `  r.get('/services', requirePerm('catalog', 'view'), (req, res) => {`);
  fs.writeFileSync(ap, a);
}
