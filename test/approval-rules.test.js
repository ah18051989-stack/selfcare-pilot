// قواعد الموافقة على الخدمة: القرار الافتراضي، ربط التشخيصات، وقاعدة التكرار حسب المدة
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { decideServiceApproval, REPEAT_THRESHOLDS_DAYS } from '../src/lib/approval-rules.js';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: 'Pilot@12345', providerPassword: 'Provider@2026' });
  return db;
}

const dayAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();

test('the service approval rule decides: automatic, refused, or reviewed', async () => {
  const db = await boot();
  try {
    const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const consult = q.get(db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
    const provider = q.get(db, 'SELECT id FROM providers ORDER BY id LIMIT 1');

    // الافتراضي: موافقة تلقائية
    let decision = decideServiceApproval(db, { service: consult, memberId: member.id, diagnosisCodes: ['M54.5'] });
    assert.equal(decision.decision, 'auto_approve');

    // رفض تلقائي
    q.run(db, "UPDATE services SET approval_mode = 'auto_reject' WHERE id = ?", consult.id);
    const refused = q.get(db, 'SELECT * FROM services WHERE id = ?', consult.id);
    decision = decideServiceApproval(db, { service: refused, memberId: member.id, diagnosisCodes: ['M54.5'] });
    assert.equal(decision.decision, 'auto_reject');

    // مراجعة
    q.run(db, "UPDATE services SET approval_mode = 'review' WHERE id = ?", consult.id);
    const reviewed = q.get(db, 'SELECT * FROM services WHERE id = ?', consult.id);
    decision = decideServiceApproval(db, { service: reviewed, memberId: member.id, diagnosisCodes: ['M54.5'] });
    assert.equal(decision.decision, 'review');

    // ربط بتشخيص: تشخيص تاني → مراجعة (مش رفض)
    q.run(db, "UPDATE services SET approval_mode = 'auto_approve' WHERE id = ?", consult.id);
    q.run(db, "INSERT INTO service_diagnoses (service_id, code, mode) VALUES (?, 'M54.5', 'allow')", consult.id);
    const bound = q.get(db, 'SELECT * FROM services WHERE id = ?', consult.id);
    const otherDx = decideServiceApproval(db, { service: bound, memberId: member.id, diagnosisCodes: ['K02.9'] });
    assert.equal(otherDx.decision, 'review', 'a service bound to M54.5 sends another diagnosis to review');
    assert.match(otherDx.reason, /M54\.5/, 'the reason names the bound diagnosis');
    assert.equal(decideServiceApproval(db, { service: bound, memberId: member.id, diagnosisCodes: ['M54.5'] }).decision, 'auto_approve');
    q.run(db, 'DELETE FROM service_diagnoses WHERE service_id = ?', consult.id);

    // قاعدة التكرار: خدمة مستقلة لكل حالة عشان مفيش تداخل
    const clone = (code) => {
      const ins = q.run(db, `INSERT INTO services (code, name, category, unit, requires_preapproval, annual_limit_count,
        contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps, approval_mode, repeat_rule)
        VALUES (?, ?, 'Labs', 'Test', 0, 12, 10000, 1000, 5000, 500, 'auto_approve', 'escalate')`,
      code, 'Repeat test ' + code);
      return q.get(db, 'SELECT * FROM services WHERE id = ?', ins.lastId);
    };
    const useAgo = (service, days) => q.run(db, `INSERT INTO approval_requests
      (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
       patient_share_estimate_piasters, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'x', 1000, 0, 'approved', ?, ?)`,
    'REQ-' + service.code, member.id, service.id, provider.id, dayAgo(days), dayAgo(days));

    const recent = clone('REPEAT-10');
    useAgo(recent, 10);
    assert.equal(decideServiceApproval(db, { service: recent, memberId: member.id }).decision, 'auto_reject', 'under a month → refused');
    assert.equal(REPEAT_THRESHOLDS_DAYS.reject, 30);

    const mid = clone('REPEAT-45');
    useAgo(mid, 45);
    assert.equal(decideServiceApproval(db, { service: mid, memberId: member.id }).decision, 'review', 'within two months → review');

    const old = clone('REPEAT-75');
    useAgo(old, 75);
    assert.equal(decideServiceApproval(db, { service: old, memberId: member.id }).decision, 'auto_approve', 'within three months → automatic');

    const fresh = clone('REPEAT-0');
    assert.equal(decideServiceApproval(db, { service: fresh, memberId: member.id }).decision, 'auto_approve', 'first time → automatic');
  } finally {
    db.close?.();
  }
});
