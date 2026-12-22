// ===== توسيع البيانات التجريبية: شركات ووثائق وبرامج ومشتركين ومقدمين وحالات كفاية =====
// بيتشغل جوه seed() بعد البيانات الأساسية، وبيستخدم نفس الخدمات والأسعار.
// كل رقم هنا مقصود: الحالات الثمانية المطلوبة في العرض موجودة بالاسم.
import { q } from './index.js';
import { computeClaim } from '../lib/money.js';
import { copayBpsForService } from '../lib/program-limits.js';

const HOUR = 3600000;

export function seedDemoVolume(db, ctx) {
  const { uid, pid, sid, priceOf, daysAgo, year } = ctx;
  const at = (n, h = 10) => daysAgo(n, h);
  const iso = (n, h = 10) => at(n, h);

  // ===== شركة تانية ووثيقة تالتة =====
  const co2 = q.run(db, `INSERT INTO companies (name, code, contact_email, phone, created_at) VALUES (?,?,?,?,?)`,
    'Zahra Foods', 'ZAHRA', 'hr@zahra-foods.example', '+20 100 111 2222', daysAgo(180, 9));
  const pol2 = q.run(db, `INSERT INTO policies
    (company_id, policy_no, name, start_date, end_date, term_months, auto_renew, status, pool_piasters, pool_used_piasters, notes, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?, 'active', ?, 0, ?, ?, ?, ?)`,
  co2.lastId, 'POL-2026-0002', 'Zahra Foods — Silver plan',
  daysAgo(45, 9).slice(0, 10), daysAgo(-320, 9).slice(0, 10), 12, 1, 3000000,
  'عقد تجريبي — الشركة التانية', uid.admin, daysAgo(45, 9), daysAgo(45, 9));
  const pol3 = q.run(db, `INSERT INTO policies
    (company_id, policy_no, name, start_date, end_date, term_months, auto_renew, status, pool_piasters, pool_used_piasters, notes, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?, 'active', ?, 0, ?, ?, ?, ?)`,
  co2.lastId, 'POL-2026-0003', 'Zahra Foods — Family plan',
  daysAgo(30, 9).slice(0, 10), daysAgo(-335, 9).slice(0, 10), 12, 1, 2000000,
  'عقد تجريبي — وثيقة العائلة', uid.admin, daysAgo(30, 9), daysAgo(30, 9));

  for (const policyId of [pol2.lastId, pol3.lastId]) {
    for (const category of ['Outpatient clinics', 'Labs', 'Imaging', 'Surgery', 'Drugs', 'Physiotherapy', 'Dental', 'Optical']) {
      q.run(db, `INSERT INTO policy_coverages (policy_id, scope, category, coverage, note) VALUES (?, 'category', ?, 'covered', NULL)`, policyId, category);
    }
  }

  // ===== برامج التغطية: 4 برامج بحدود مختلفة =====
  const mkProgram = (policyId, name, nameAr, max, limits) => {
    const r = q.run(db, `INSERT INTO policy_programs (policy_id, name, name_ar, annual_max_piasters, note, active, created_at, updated_at)
      VALUES (?,?,?,?,?,1,?,?)`, policyId, name, nameAr, max, 'برنامج تجريبي', at(60, 9), at(60, 9));
    for (const [category, subLimit, copayBps] of limits) {
      q.run(db, `INSERT INTO program_limits (program_id, category, sub_limit_piasters, copay_bps, created_at, updated_at)
        VALUES (?,?,?,?,?,?)`, r.lastId, category, subLimit, copayBps, at(60, 9), at(60, 9));
    }
    return r.lastId;
  };
  // البرنامج الأساسي (Nile) موجود؛ نضيف برنامج تاني على نفس الوثيقة
  const goldPlus = mkProgram(ctx.policyId, 'Gold Plus', 'البرنامج الذهبي بلس', 40000000, [
    ['dental', 500000, 2000], ['optical', 300000, 2000], ['pregnancy_delivery', 2500000, 0],
    ['drugs', 0, 1500], ['radiology', 0, 2500], ['labs', 0, 1500], ['consultation', 0, 1500], ['physiotherapy', 0, 2000],
  ]);
  const silver = mkProgram(pol2.lastId, 'Silver', 'البرنامج الفضي', 15000000, [
    ['dental', 200000, 3000], ['optical', 120000, 3000], ['drugs', 0, 2000], ['radiology', 0, 3000],
    ['labs', 0, 2500], ['consultation', 0, 3000], ['physiotherapy', 0, 3000],
  ]);
  const family = mkProgram(pol3.lastId, 'Family', 'برنامج العائلة', 10000000, [
    ['dental', 150000, 4000], ['optical', 100000, 4000], ['drugs', 0, 2500], ['radiology', 0, 3500],
    ['labs', 0, 3000], ['consultation', 0, 4000], ['physiotherapy', 0, 3500],
  ]);

  // ===== مقدمين إضافيين: مركز أسنان + مقدم خارج الشبكة =====
  // مركز أسنان: التخصص هو اللي بيخليه ياخد خدمات الأسنان
  const dentalCentre = q.run(db, `INSERT INTO providers (name, type, city, tier, active, specialty, created_at) VALUES (?,?,?,?,1,?,?)`,
    'Smile Dental Centre', 'clinic', 'Cairo', 'gold', 'Dental', at(120, 9));
  // مقدم بره الشبكة: متسجل بس مش فعّال في الشبكة
  const outside = q.run(db, `INSERT INTO providers (name, type, city, tier, active, created_at) VALUES (?,?,?,?,0,?)`,
    'Delta Care Clinic (out of network)', 'clinic', 'Alexandria', 'silver', at(120, 9));

  const priceFor = (providerId, category, factor) => {
    for (const [code, serviceId] of Object.entries(sid)) {
      const svc = q.get(db, 'SELECT * FROM services WHERE id = ?', serviceId);
      if (!svc || String(svc.category) !== category) continue;
      const price = Math.round(Number(svc.contract_price_piasters) * factor);
      q.run(db, `INSERT INTO price_list_items (provider_id, service_id, price_piasters, active, updated_at)
        VALUES (?,?,?,1,?)`, providerId, serviceId, price, at(100, 9));
    }
  };
  for (const category of ['Dental', 'Outpatient clinics']) priceFor(dentalCentre.lastId, category, 1.05);
  for (const category of ['Outpatient clinics', 'Labs', 'Imaging', 'Drugs']) priceFor(outside.lastId, category, 1.1);

  // ===== المشتركين: 26 مشترك على البرامج الأربعة =====
  const families = [
    ['Hassan', 'male'], ['Mona', 'female'], ['Karim', 'male'], ['Salma', 'female'], ['Tarek', 'male'],
    ['Nour', 'female'], ['Omar', 'male'], ['Yasmin', 'female'], ['Sherif', 'male'], ['Dina', 'female'],
    ['Amr', 'male'], ['Hala', 'female'], ['Khaled', 'male'], ['Rania', 'female'], ['Mostafa', 'male'],
    ['Aya', 'female'], ['Ibrahim', 'male'], ['Farida', 'female'], ['Youssef', 'male'], ['Menna', 'female'],
    ['Adel', 'male'], ['Sara', 'female'], ['Hany', 'male'], ['Nada', 'female'], ['Sameh', 'male'], ['Laila', 'female'],
  ];
  const members = [];
  let seq = 0;
  for (const [name, gender] of families) {
    seq += 1;
    const programPick = seq % 4 === 0 ? goldPlus : seq % 4 === 1 ? ctx.programId : seq % 4 === 2 ? silver : family;
    const policyPick = (seq % 4 === 0 || seq % 4 === 1) ? ctx.policyId : (seq % 4 === 2 ? pol2.lastId : pol3.lastId);
    const dependent = seq % 3 === 0;
    const r = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, policy_id, program_id,
        subscriber_type, gender, locale, active, created_at)
      VALUES (?,?,?, 'member', ?, ?, ?, ?, ?, 'ar', 1, ?)`,
    `demo.member${seq}@demo.local`, ctx.hash, `${name} Family ${seq}`, `DM-${3000 + seq}`, policyPick, programPick,
    dependent ? (gender === 'female' ? 'spouse' : 'child') : 'employee', gender, at(50, 9));
    members.push({ id: r.lastId, name, gender, policyId: policyPick, programId: programPick });
  }
  // المشترك الأساسي (member@demo.local) على برنامج Nile الأساسي
  members.unshift({ id: uid.member, name: 'Mona Ibrahim', gender: 'male', policyId: ctx.policyId, programId: ctx.programId });

  // ===== موافقات ومطالبات =====
  const providers = q.all(db, 'SELECT id, name, type, active FROM providers ORDER BY id');
  const inNetwork = providers.filter((p) => Number(p.active) === 1);
  const serviceList = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY id');
  let reqSeq = Number(q.get(db, 'SELECT COUNT(*) AS c FROM approval_requests').c);
  let claimSeq = Number(q.get(db, 'SELECT COUNT(*) AS c FROM claims').c);
  const nextReqNo = () => `REQ-${year}-${String(++reqSeq).padStart(4, '0')}`;
  const nextClaimNo = () => `CLM-${year}-${String(++claimSeq).padStart(4, '0')}`;

  const makeRequest = ({ member, service, provider, amount, status, day, decidedDay, reason, source = 'member', visitId = null }) => {
    const price = priceOf(provider.id, service.code) ?? Number(service.contract_price_piasters);
    const copay = copayBpsForService(db, member.id, { category: service.category });
    const est = computeClaim({
      invoicePiasters: amount, contractPricePiasters: price, patientShareBps: copay,
      patientShareCapPiasters: service.patient_share_cap_piasters, adminFeeBps: service.admin_fee_bps,
    });
    const r = q.run(db, `INSERT INTO approval_requests (request_no, member_id, service_id, provider_id, medical_recommendation,
        estimated_amount_piasters, unit_price_piasters, patient_share_estimate_piasters, status, decided_by, decided_at,
        decision_reason, created_by, source, visit_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    nextReqNo(), member.id, service.id, provider.id, 'حالة تجريبية للعرض', amount, price, est.patientShare, status,
    status === 'pending' ? null : uid.approvals, status === 'pending' ? null : iso(decidedDay ?? day, 12),
    status === 'rejected' ? (reason || 'الخدمة غير مغطاة في هذا البرنامج') : null,
    member.id, source, visitId, iso(day, 9), iso(day, 9));
    return { id: r.lastId, price, amount };
  };

  const makeClaim = ({ request, member, service, provider, invoice, status = 'calculated', day, withInvoice = true, rejectionReason = null }) => {
    const price = request.price;
    const copay = copayBpsForService(db, member.id, { category: service.category });
    const calc = computeClaim({
      invoicePiasters: invoice, contractPricePiasters: price, patientShareBps: copay,
      patientShareCapPiasters: service.patient_share_cap_piasters, adminFeeBps: service.admin_fee_bps,
    });
    if (!request.id || !member.id || !provider.id || !service.id) console.log('DEBUG missing ids', JSON.stringify({ req: request.id, m: member.id, p: provider.id, s: service.id }));
    const claimNo = nextClaimNo();
    const check = q.get(db, 'SELECT id FROM approval_requests WHERE id = ?', request.id);
    if (!check) console.log('DEBUG request missing', request.id);
    const dup = q.get(db, 'SELECT id FROM claims WHERE approval_request_id = ?', request.id);
    if (dup) console.log('DEBUG duplicate request', request.id, 'already claim', dup.id);
    const r = q.run(db, `INSERT INTO claims (claim_no, approval_request_id, member_id, provider_id, service_id, status,
        invoice_no, invoice_amount_piasters, unit_price_piasters, billable_piasters, discount_piasters, admin_fee_piasters,
        patient_share_piasters, net_payable_piasters, paid_piasters, rejection_reason, created_by, calculated_by, calculated_at,
        rejected_at, rejected_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    claimNo, request.id, member.id, provider.id, service.id, status,
    withInvoice ? `EINV-${year}-${String(claimSeq).padStart(4, '0')}` : null,
    invoice, calc.billable, calc.billable, calc.discount, calc.adminFee, calc.patientShare,
    status === 'rejected' ? 0 : calc.netPayable, 0, rejectionReason, uid.claims, uid.claims, iso(day, 11),
    status === 'rejected' ? iso(day, 14) : null, status === 'rejected' ? uid.claims : null, iso(day, 11), iso(day, 11));
    // دورة الخدمة: المطالبة معناها الخدمة اتعملت، فنسجل استلام/بدء/تسليم مقدم الخدمة وتأكيد المشترك
    // التواريخ بتتحسب من تاريخ إنشاء الطلب نفسه، فتكون بالترتيب: طلب ← استلام ← بدء ← تسليم ← تأكيد
    const provUser = q.get(db, "SELECT id FROM users WHERE role = 'provider' AND provider_id = ? ORDER BY id LIMIT 1", provider.id);
    const reqRow = q.get(db, 'SELECT created_at, decided_at FROM approval_requests WHERE id = ?', request.id);
    // البداية من تاريخ الموافقة (أو إنشاء الطلب لو لسه)، عشان الاستلام ميجيش قبل الموافقة
    const baseIso = (reqRow && (reqRow.decided_at || reqRow.created_at)) || iso(day, 9);
    const baseMs = new Date(baseIso).getTime();
    const plusH = (h) => new Date(baseMs + h * HOUR).toISOString();
    const receivedAt = plusH(2), startedAt = plusH(3), deliveredAt = plusH(26), confirmedAt = plusH(27);
    q.run(db, `UPDATE approval_requests SET received_at = ?, received_by = ?, started_at = ?, started_by = ?,
                 delivered_at = ?, delivered_by = ?, member_confirmed_at = ?, member_confirmed_by = ?, updated_at = ?
               WHERE id = ?`,
    receivedAt, provUser ? provUser.id : null, startedAt, provUser ? provUser.id : null,
    deliveredAt, provUser ? provUser.id : null, confirmedAt, member.id, confirmedAt, request.id);
    // نفس الخطوات تتسجل في سجل التدقيق، عشان السجل يبان على الكيان نفسه
    const ev = (actorId, action, entity, entityId, at) => q.run(db,
      'INSERT INTO audit_events (actor_id, action, entity, entity_id, details, created_at) VALUES (?,?,?,?,?,?)',
      actorId, action, entity, String(entityId), null, at);
    ev(provUser ? provUser.id : null, 'service.received', 'approval_request', request.id, receivedAt);
    ev(provUser ? provUser.id : null, 'service.started', 'approval_request', request.id, startedAt);
    ev(provUser ? provUser.id : null, 'service.delivered', 'approval_request', request.id, deliveredAt);
    ev(member.id, 'member.confirmed', 'approval_request', request.id, confirmedAt);
    ev(uid.claims, 'claim.created', 'claim', r.lastId, iso(day, 11));
    if (status !== 'received') ev(uid.claims, 'claim.calculated', 'claim', r.lastId, iso(day, 11));
    return { id: r.lastId, calc };
  };

  // 40 مطالبة على حالات مختلفة
  const claimRows = [];
  for (let i = 0; i < 40; i += 1) {
    const member = members[i % members.length];
    const service = serviceList[i % serviceList.length];
    const provider = inNetwork[i % inNetwork.length];
    const day = 5 + (i % 25);
    const amount = Math.round(Number(service.contract_price_piasters) * (1 + (i % 3) * 0.1));
    const req = makeRequest({ member, service, provider, amount, status: 'approved', day, decidedDay: day });
    const status = i % 7 === 0 ? 'paid' : i % 5 === 0 ? 'partially_paid' : i % 11 === 0 ? 'received' : 'calculated';
    const row = makeClaim({ request: req, member, service, provider, invoice: amount, status, day: day + 1 });
    if (status === 'paid') {
      q.run(db, 'UPDATE claims SET paid_piasters = net_payable_piasters WHERE id = ?', row.id);
    } else if (status === 'partially_paid') {
      q.run(db, 'UPDATE claims SET paid_piasters = ? WHERE id = ?', Math.round(row.calc.netPayable / 2), row.id);
    }
    claimRows.push({ ...row, member, service, provider });
  }

  // 20 موافقة إضافية: معلقة ومرفوضة وطلبات مستندات
  for (let i = 0; i < 20; i += 1) {
    const member = members[(i + 3) % members.length];
    const service = serviceList[(i + 2) % serviceList.length];
    const provider = inNetwork[(i + 1) % inNetwork.length];
    const status = i % 3 === 0 ? 'pending' : i % 3 === 1 ? 'rejected' : 'documents_requested';
    makeRequest({ member, service, provider, amount: Number(service.contract_price_piasters), status, day: 3 + i, decidedDay: 3 + i });
  }

  // ===== الحالات الثمانية المطلوبة =====
  const caseOf = (label) => ({ label });

  // 1) مشترك عدّى الحد السنوي بالمبلغ: برنامج صغير + مطالبة كبيرة معتمدة
  {
    const member = members[members.length - 1];
    const service = serviceList.find((s) => s.code === 'SURG-APP');
    const provider = inNetwork[0];
    q.run(db, 'UPDATE policy_programs SET annual_max_piasters = ? WHERE id = ?', 5000000, member.programId);
    const req = makeRequest({ member, service, provider, amount: 6000000, status: 'approved', day: 20, decidedDay: 20 });
    const row = makeClaim({ request: req, member, service, provider, invoice: 6000000, status: 'calculated', day: 21 });
    claimRows.push({ ...row, member, service, provider, caseOf: caseOf('over_annual_max') });
  }
  // 2) مشترك عدّى حد فرعي (أسنان)
  {
    const member = members[1];
    const service = serviceList.find((s) => s.code === 'DENT-CROWN');
    const provider = inNetwork.find((p) => p.type === 'clinic') || inNetwork[0];
    for (let i = 0; i < 3; i += 1) {
      const req = makeRequest({ member, service, provider, amount: 300000, status: 'approved', day: 10 + i, decidedDay: 10 + i });
      const row = makeClaim({ request: req, member, service, provider, invoice: 300000, status: 'calculated', day: 11 + i });
      claimRows.push({ ...row, member, service, provider, caseOf: caseOf('over_dental_sublimit') });
    }
  }
  // 3) خدمة عدّت حد المرات (أشعة المخ: الحد 2)
  {
    const member = members[2];
    const service = serviceList.find((s) => s.code === 'RAD-MRI');
    const provider = inNetwork.find((p) => p.type === 'scan') || inNetwork[0];
    for (let i = 0; i < 3; i += 1) {
      const req = makeRequest({ member, service, provider, amount: 350000, status: 'approved', day: 8 + i, decidedDay: 8 + i });
      const row = makeClaim({ request: req, member, service, provider, invoice: 350000, status: 'calculated', day: 9 + i });
      claimRows.push({ ...row, member, service, provider, caseOf: caseOf('over_count_limit') });
    }
  }
  // 4) طلب أسنان من مقدم مش مركز أسنان (مرفوض)
  {
    const member = members[3];
    const service = serviceList.find((s) => s.code === 'DENT-FILL');
    const provider = inNetwork.find((p) => p.type === 'lab') || inNetwork[0];
    makeRequest({ member, service, provider, amount: 90000, status: 'rejected', day: 14, decidedDay: 14,
      reason: 'خدمات الأسنان بتتعمل في مراكز الأسنان المعتمدة بس' });
  }
  // 5) خدمة بره برايس ليست المقدم (مرفوضة)
  {
    const member = members[4];
    const service = serviceList.find((s) => s.code === 'IMMUNO-01') || serviceList[0];
    const provider = inNetwork.find((p) => p.type === 'pharmacy') || inNetwork[0];
    makeRequest({ member, service, provider, amount: 250000, status: 'rejected', day: 15, decidedDay: 15,
      reason: 'الخدمة مش في قائمة أسعار المقدم' });
  }
  // 6) استرداد خارج الشبكة: مطالبة عند مقدم خارج الشبكة بنسبة استرداد
  {
    const member = members[5];
    const service = serviceList.find((s) => s.code === 'CONSULT-01');
    const provider = { id: outside.lastId, name: 'Delta Care Clinic (out of network)', type: 'clinic' };
    const req = makeRequest({ member, service, provider, amount: 50000, status: 'approved', day: 18, decidedDay: 18, source: 'member' });
    const row = makeClaim({ request: req, member, service, provider, invoice: 50000, status: 'calculated', day: 19 });
    claimRows.push({ ...row, member, service, provider, caseOf: caseOf('out_of_network_refund') });
  }
  // 7) استثناء معتمد من وعاء الاستثناءات
  {
    const member = members[6];
    const service = serviceList.find((s) => s.code === 'PHYSIO-06');
    const provider = inNetwork.find((p) => p.type === 'hospital') || inNetwork[0];
    const req = makeRequest({ member, service, provider, amount: 400000, status: 'approved', day: 16, decidedDay: 16 });
    const ex = q.run(db, `INSERT INTO policy_exceptions (policy_id, member_id, service_id, request_id, amount_piasters, status, decided_by, decided_at, reason, created_at)
      VALUES (?,?,?,?,?, 'approved', ?, ?, ?, ?)`,
    member.policyId, member.id, service.id, req.id, 500000, uid.approvals, at(16, 9),
    'استثناء معتمد فوق حد العلاج الطبيعي من وعاء الاستثناءات', at(16, 9));
    q.run(db, 'UPDATE policies SET pool_used_piasters = pool_used_piasters + ? WHERE id = ?', 500000, member.policyId);
    q.run(db, 'UPDATE approval_requests SET policy_exception_id = ? WHERE id = ?', ex.lastId, req.id);
    const row = makeClaim({ request: req, member, service, provider, invoice: 400000, status: 'calculated', day: 17 });
    claimRows.push({ ...row, member, service, provider, caseOf: caseOf('exception_approved') });
  }
  // 8) مطالبة مرفوضة بكود رفض + مطالبة عليها خصم في التسوية
  {
    const member = members[7];
    const service = serviceList.find((s) => s.code === 'LAB-CBC');
    const provider = inNetwork.find((p) => p.type === 'lab') || inNetwork[0];
    const req = makeRequest({ member, service, provider, amount: 15000, status: 'approved', day: 12, decidedDay: 12 });
    const rejected = makeClaim({ request: req, member, service, provider, invoice: 15000, status: 'rejected', day: 13,
      rejectionReason: 'الفاتورة مكررة — نفس التحليل اتعمل في نفس اليوم' });
    claimRows.push({ ...rejected, member, service, provider, caseOf: caseOf('rejected_with_code') });

    const req2 = makeRequest({ member, service, provider, amount: 15000, status: 'approved', day: 13, decidedDay: 13 });
    const deducted = makeClaim({ request: req2, member, service, provider, invoice: 15000, status: 'calculated', day: 14 });
    claimRows.push({ ...deducted, member, service, provider, caseOf: caseOf('deducted_in_settlement') });
  }

  // ===== زيارات مربوطة بموافقات (الطلب مربوط بزيارة) =====
  for (const row of claimRows.slice(0, 12)) {
    const v = q.run(db, `INSERT INTO visits (visit_no, member_id, provider_id, visit_date, complaint, created_at)
      VALUES (?,?,?,?,?,?)`, `VIS-${year}-${String(row.id).padStart(4, '0')}`, row.member.id, row.provider.id,
    iso(5, 9), 'زيارة تجريبية', iso(5, 9));
    const reqRow = q.get(db, 'SELECT approval_request_id FROM claims WHERE id = ?', row.id);
    if (reqRow) q.run(db, 'UPDATE approval_requests SET visit_id = ? WHERE id = ?', v.lastId, reqRow.approval_request_id);
  }

  // ===== 3 باتشات تسوية + سداد جزئي + خصم =====
  const batchProviders = [...new Set(claimRows.map((r) => r.provider.id))].slice(0, 3);
  let batchSeq = Number(q.get(db, 'SELECT COUNT(*) AS c FROM claim_batches').c);
  for (const providerId of batchProviders) {
    batchSeq += 1;
    const rows = claimRows.filter((r) => r.provider.id === providerId && r.calc && r.calc.netPayable > 0).slice(0, 4);
    if (!rows.length) continue;
    const subtotal = rows.reduce((s, r) => s + Number(r.calc.billable), 0);
    const adminFee = rows.reduce((s, r) => s + Number(r.calc.adminFee), 0);
    const deductions = rows.reduce((s, r) => s + Number(r.calc.patientShare), 0);
    const net = rows.reduce((s, r) => s + Number(r.calc.netPayable), 0);
    const b = q.run(db, `INSERT INTO claim_batches (batch_no, provider_id, status, period_year, period_month,
        subtotal_piasters, admin_fee_piasters, deductions_piasters, net_piasters, settled_piasters, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    `BT-${year}-${String(batchSeq).padStart(4, '0')}`, providerId, 'closed', year, 11,
    subtotal, adminFee, deductions, net, 0, uid.claims, at(6, 9), at(6, 9));
    rows.forEach((r, i) => {
      q.run(db, 'UPDATE claims SET batch_id = ?, batch_position = ? WHERE id = ?', b.lastId, i + 1, r.id);
    });
    // سداد جزئي على أول باتش
    if (batchSeq === 2) {
      const pay = Math.round(net / 2);
      q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, created_by, created_at)
        VALUES (?,?,?,?,?,?,?)`, rows[0].id, pay, 'bank_transfer', 'TRX-DEMO-PARTIAL', 'سداد جزئي تجريبي', uid.claims, at(3, 9));
      q.run(db, 'UPDATE claims SET paid_piasters = ?, status = ? WHERE id = ?', pay, 'partially_paid', rows[0].id);
      q.run(db, 'UPDATE claim_batches SET settled_piasters = ? WHERE id = ?', pay, b.lastId);
    }
    // خصم مطبق في التسوية على الباتش التالت
    if (batchSeq === 3) {
      q.run(db, `INSERT INTO claim_deductions (batch_id, claim_id, provider_id, category, amount_piasters, reason, status, created_by, created_at)
        VALUES (?,?,?,?,?,?, 'upheld', ?, ?)`, b.lastId, rows[0].id, providerId, 'duplicate_billing', 25000,
      'فاتورة مكررة — خصم مطبق في التسوية', uid.claims, at(2, 9));
      q.run(db, 'UPDATE claim_batches SET deductions_piasters = deductions_piasters + ? WHERE id = ?', 25000, b.lastId);
    }
  }

  // كل مطالبة ليها رقم فاتورة (شرط العرض)
  q.run(db, `UPDATE claims SET invoice_no = 'EINV-' || claim_no WHERE invoice_no IS NULL OR invoice_no = ''`);

  return {
    companies: 2, policies: 3, programs: 4, members: members.length,
    providers: providers.length + 2, claims: claimRows.length, cases: 8,
  };
}
