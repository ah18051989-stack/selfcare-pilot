// استهلاك التغطية: سعر الخدمة ناقص تحمّل المشترك، وخصم التعاقد مش بيستهلك تغطية.
// مثال أحمد: تغطية 100,000 وخدمة بـ 50,000 وتحمّل 10% → التغطية بتتستهلك 45,000.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { coverageConsumedOf, coverageByService, coverageTotalForMember, coverageTotalForPolicy } from '../src/lib/coverage-usage.js';

const boot = async () => {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: 'Pilot@12345' });
  return db;
};

const insertClaim = (db, { memberId, providerId, serviceId, billable, invoice, share }) => {
  // كل مطالبة محتاجة طلب موافقة خاص بيها (العلاقة واحدة لواحد)
  const requestId = q.run(db, `INSERT INTO approval_requests
    (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
     unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
    VALUES (?,?,?,?, 'test', ?, ?, ?, 'approved', ?, 'member', ?, ?)`,
  'TMP-' + Math.random().toString(16).slice(2, 10), memberId, serviceId, providerId, billable, billable, share,
  memberId, new Date().toISOString(), new Date().toISOString()).lastId;
  const id = q.run(db, `INSERT INTO claims
    (claim_no, approval_request_id, member_id, provider_id, service_id, status,
     invoice_amount_piasters, unit_price_piasters, billable_piasters, discount_piasters,
     admin_fee_piasters, patient_share_piasters, net_payable_piasters, paid_piasters, coverage, created_at)
    VALUES (?,?,?,?,?, 'calculated', ?,?,?,?, 0, ?, ?, 0, 'chargeable', ?)`,
  'CLM-T-' + Math.random().toString(16).slice(2, 8), requestId, memberId, providerId, serviceId,
  invoice, billable, billable, invoice - billable, share, billable - share, new Date().toISOString()).lastId;
  return id;
};

test('coverage: a 10% co-pay on a 50,000 service consumes 45,000 of coverage', () => {
  // الأرقام بالقرش: 50,000 جنيه = 5,000,000 قرش
  const claim = { billable_piasters: 5000000, patient_share_piasters: 500000 };
  assert.equal(coverageConsumedOf(claim), 4500000, 'the co-pay is not charged to the coverage');
});

test('coverage: a contract discount does not consume coverage', async () => {
  const db = await boot();
  const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
  const provider = q.get(db, "SELECT * FROM providers WHERE type = 'hospital' LIMIT 1");
  const service = q.get(db, "SELECT * FROM services WHERE code = 'RAD-MRI'");

  // فاتورة 60,000 وسعر تعاقد 50,000 وتحمّل 10% → التغطية تستهلك 45,000 بس
  // بنقيس الفرق قبل وبعد، لأن البيانات التجريبية فيها مطالبات أصلًا
  const beforeMember = coverageTotalForMember(db, { memberId: member.id });
  const beforePolicy = coverageTotalForPolicy(db, { policyId: member.policy_id });
  const beforeService = (coverageByService(db, { memberId: member.id }).get(Number(service.id)) || {}).consumed || 0;

  insertClaim(db, { memberId: member.id, providerId: provider.id, serviceId: service.id, billable: 5000000, invoice: 6000000, share: 500000 });

  const row = coverageByService(db, { memberId: member.id }).get(Number(service.id));
  assert.ok(row, 'the service has a consumption row');
  assert.equal(row.consumed - beforeService, 4500000, 'only the contract price minus the co-pay is consumed');
  assert.equal(coverageTotalForMember(db, { memberId: member.id }) - beforeMember, 4500000);
  assert.equal(coverageTotalForPolicy(db, { policyId: member.policy_id }) - beforePolicy, 4500000);
});

test('coverage: a rejected claim consumes nothing', async () => {
  const db = await boot();
  const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
  const provider = q.get(db, "SELECT * FROM providers WHERE type = 'hospital' LIMIT 1");
  const service = q.get(db, "SELECT * FROM services WHERE code = 'LAB-CBC'");
  const before = coverageTotalForMember(db, { memberId: member.id });
  const id = insertClaim(db, { memberId: member.id, providerId: provider.id, serviceId: service.id, billable: 15000, invoice: 15000, share: 1500 });
  assert.equal(coverageTotalForMember(db, { memberId: member.id }) - before, 13500, 'price minus the co-pay');
  q.run(db, "UPDATE claims SET status = 'rejected' WHERE id = ?", id);
  assert.equal(coverageTotalForMember(db, { memberId: member.id }) - before, 0, 'a rejected claim does not eat coverage');
});
