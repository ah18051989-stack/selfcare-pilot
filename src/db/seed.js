// بيانات وهمية بالكامل - مفيش أي بيانات حقيقية هنا.
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { q, tx, isEmpty, openDb, migrate } from './index.js';
import { computeClaim } from '../lib/money.js';
import { loadConfig } from '../config.js';
import { dispenseDrugs } from '../lib/dispense.js';

const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const daysAgo = (n, hour = 10, minute = 0) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(hour, minute, 0, 0);
  return iso(d);
};
const year = new Date().getUTCFullYear();

export async function seed(db, { password = 'Pilot@12345', providerPassword = 'Provider@2026' } = {}) {
  if (!isEmpty(db)) return { seeded: false };

  const hash = await bcrypt.hash(password, 10);
  const providerHash = await bcrypt.hash(providerPassword, 10);

  tx(db, () => {
    // ===== مقدمو الخدمة (الشبكة الطبية) =====
    // [key, name, type, city, parentKey, specialty]
    const providers = [
      ['hospital', 'مستشفى النيل التخصصي', 'hospital', 'القاهرة', null, null],
      ['clinic', 'عيادات الشفاء التخصصية', 'clinic', 'القاهرة', null, null],
      ['lab', 'معمل النور للتحاليل', 'lab', 'الجيزة', null, null],
      ['scan', 'مركز الشروق للأشعة', 'scan', 'القاهرة', null, null],
      ['drOrtho', 'د. أحمد سمير', 'doctor', 'القاهرة', 'hospital', 'استشاري جراحة العظام'],
      ['drInternal', 'د. منى فتحي', 'doctor', 'القاهرة', 'hospital', 'استشاري الباطنة العامة'],
      ['pharmacy', 'صيدليات النيل — فرع المعادي', 'pharmacy', 'القاهرة', null, null],
    ];
    const pid = {};
    for (const [key, name, type, city, parentKey, specialty] of providers) {
      const r = q.run(db, `INSERT INTO providers (name, type, city, parent_id, specialty, created_at)
                           VALUES (?,?,?,?,?,?)`,
      name, type, city, parentKey ? pid[parentKey] : null, specialty, daysAgo(90, 9));
      pid[key] = r.lastId;
    }

    // ===== المستخدمون =====
    const users = [
      ['admin@demo.local', 'محمود عبد الحميد', 'admin', null, null, hash],
      ['approvals@demo.local', 'د. هالة سامي', 'approvals', null, null, hash],
      ['claims@demo.local', 'كريم فؤاد', 'claims', null, null, hash],
      ['member@demo.local', 'منى إبراهيم', 'member', 'EMP-1001', null, hash],
      ['hospital@demo.local', 'إدارة مستشفى النيل', 'provider', null, pid.hospital, providerHash],
      ['doctor.ortho@demo.local', 'د. أحمد سمير', 'provider', null, pid.drOrtho, providerHash],
      ['doctor.internal@demo.local', 'د. منى فتحي', 'provider', null, pid.drInternal, providerHash],
      ['pharmacy@demo.local', 'محمد صابر', 'provider', null, pid.pharmacy, providerHash],
    ];
    const uid = {};
    for (const [mail, name, role, emp, providerId, hashValue] of users) {
      const r = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, provider_id, created_at)
                           VALUES (?,?,?,?,?,?,?)`, mail, hashValue, name, role, emp, providerId, daysAgo(30, 8));
      uid[role] = uid[role] || r.lastId;
      uid[mail] = r.lastId;
    }

    // ===== الخدمات =====
    // [code, name, category, contract_price, share%, cap, admin%]
    const services = [
      // [code, name, category, price, shareBps, cap, adminBps, description, unit, requiresPreapproval, annualLimit]
      ['CONSULT-01', 'استشارة تخصصية', 'عيادات خارجية', 40000, 2000, 10000, 500, 'استشارة عند طبيب متخصص في العيادة الخارجية', 'زيارة', 1, 12],
      ['LAB-CBC', 'صورة دم كاملة (CBC)', 'تحاليل', 15000, 1000, 5000, 500, 'تحليل صورة دم كاملة بالمعمل', 'تحليل', 0, 24],
      ['RAD-MRI', 'رنين مغناطيسي على المخ', 'أشعة', 350000, 2000, 50000, 500, 'أشعة رنين مغناطيسي على المخ بالصبغة', 'فحص', 1, 2],
      ['SURG-APP', 'استئصال الزائدة الدودية', 'عمليات', 1800000, 1000, 150000, 300, 'عملية استئصال الزائدة الدودية بالمنظار', 'عملية', 1, 1],
      ['DRUG-30', 'روشتة أدوية شهرية (مزمن)', 'أدوية', 90000, 1500, 15000, 200, 'روشتة أدوية الأمراض المزمنة لمدة شهر', 'روشتة', 0, 12],
      ['PHYSIO-06', 'علاج طبيعي - 6 جلسات', 'علاج طبيعي', 120000, 2500, 20000, 500, 'برنامج علاج طبيعي من 6 جلسات', 'برنامج', 1, 2],
    ];
    const sid = {};
    const serviceByCode = {};
    for (const [code, name, category, price, shareBps, cap, adminBps, description, unit, requiresPreapproval, annualLimit] of services) {
      const r = q.run(db, `INSERT INTO services
        (code, name, category, description, unit, requires_preapproval, annual_limit_count,
         contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      code, name, category, description, unit, requiresPreapproval, annualLimit, price, shareBps, cap, adminBps);
      sid[code] = r.lastId;
      serviceByCode[code] = { id: r.lastId, contract_price_piasters: price, patient_share_bps: shareBps, patient_share_cap_piasters: cap, admin_fee_bps: adminBps, name };
    }

    // ===== قوائم أسعار مقدمي الخدمة =====
    // [providerKey, serviceCode, price]
    const priceSeed = [
      ['hospital', 'CONSULT-01', 42000],
      ['hospital', 'LAB-CBC', 16000],
      ['hospital', 'RAD-MRI', 360000],
      ['hospital', 'SURG-APP', 1850000],
      ['hospital', 'DRUG-30', 95000],
      ['hospital', 'PHYSIO-06', 125000],
      ['clinic', 'CONSULT-01', 40000],
      ['clinic', 'DRUG-30', 92000],
      ['clinic', 'PHYSIO-06', 130000],
      ['clinic', 'LAB-CBC', 15500],
      ['lab', 'LAB-CBC', 14000],
      ['lab', 'DRUG-30', 88000],
      ['scan', 'RAD-MRI', 340000],
      ['scan', 'LAB-CBC', 15000],
      ['scan', 'CONSULT-01', 45000],
    ];
    const priceOf = (providerKey, code) => {
      const hit = priceSeed.find((p) => p[0] === providerKey && p[1] === code);
      return hit ? hit[2] : serviceByCode[code].contract_price_piasters;
    };
    for (const [providerKey, code, price] of priceSeed) {
      q.run(db, `INSERT INTO price_list_items (provider_id, service_id, price_piasters, updated_by, updated_at)
                 VALUES (?,?,?,?,?)`, pid[providerKey], sid[code], price, uid.admin, daysAgo(20, 10));
    }

    // ===== طلبات الموافقة =====
    const requests = [
      // [service, providerKey, recommendation, amount, status, decided, reason, createdDay, decidedDay]
      ['RAD-MRI', 'hospital', 'صداع مزمن مع دوخة من 3 أسابيع، الطبيب طالب رنين على المخ لاستبعاد أي مشكلة في الأوعية.', 380000, 'pending', false, null, 2, null],
      ['CONSULT-01', 'clinic', 'ألم متكرر في الركبة اليمنى بعد مجهود، محتاج استشارة عظام.', 45000, 'pending', false, null, 1, null],
      ['SURG-APP', 'hospital', 'ألم حاد في الجانب الأيمن أسفل البطن مع حرارة، التشخيص المبدئي التهاب زائدة حاد.', 2000000, 'documents_requested', true, 'مطلوب تقرير الطبيب المعالج + تقرير الأشعة المقطعية + تحاليل صورة الدم قبل القرار.', 6, 5],
      ['PHYSIO-06', 'clinic', 'جلسات علاج طبيعي بعد إصابة رياضية في الكتف.', 130000, 'rejected', true, 'الخدمة غير مشمولة في لائحة العلاج لهذه الفئة، وممكن إعادة التقديم بعد تحديث التقرير الطبي.', 9, 8],
      ['LAB-CBC', 'lab', 'متابعة دورية لصورة الدم بسبب أنيميا مزمنة.', 15000, 'approved', true, 'موافقة - الحالة مستوفية لشروط اللائحة.', 4, 3],
      ['DRUG-30', 'clinic', 'روشتة أدوية الضغط الشهري، 3 أصناف مزمنة.', 95000, 'approved', true, 'موافقة - دواء مزمن ضمن اللائحة.', 12, 11],
      ['CONSULT-01', 'clinic', 'استشارة باطنة عامة مع متابعة نتائج التحاليل.', 40000, 'approved', true, 'موافقة.', 16, 15],
      ['RAD-MRI', 'hospital', 'رنين على الفقرات القطنية بسبب ألم أسفل الظهر ممتد للساق.', 360000, 'approved', true, 'موافقة - بعد مراجعة تقرير الطبيب.', 22, 21],
      ['SURG-APP', 'hospital', 'عملية استئصال الزائدة - حالة طارئة تمت بالفعل.', 1750000, 'approved', true, 'موافقة استثنائية - حالة طارئة.', 26, 25],
      ['CONSULT-01', 'drOrtho', 'ألم في مفصل الكتف اليمين من شهر، محتاج استشارة عظام متخصصة.', 45000, 'pending', false, null, 1, null],
      ['CONSULT-01', 'drInternal', 'متابعة ضغط وسكر مع استشارة باطنة، مع تحاليل دورية.', 43000, 'approved', true, 'موافقة - متابعة دورية.', 5, 4],
      // كشف عرض المساعدين: تحاليل + أشعة + روشتة، ونتائج مكتوبة عشان تظهر في رد المساعد
      ['LAB-CBC', 'hospital', 'صورة دم كاملة لمتابعة الأنيميا والصداع المزمن.', 18000, 'approved', true, 'موافقة - الحالة مستوفية لشروط اللائحة.', 2, 2,
        'هيموجلوبين 10.8 جم/دل (أنيميا بسيطة) — كرات الدم البيضاء 7.2 ألف — الصفائح 260 ألف — MCV 76 (منخفض).'],
      ['RAD-MRI', 'hospital', 'رنين مغناطيسي على المخ بدون صبغة بسبب الصداع المزمن.', 390000, 'approved', true, 'موافقة - بعد مراجعة تقرير الطبيب.', 2, 2,
        'مفيش علامات حادة: مفيش نزيف ولا كتلة ولا جلطة. الجيوب الأنفية سليمة. توصية: متابعة دوائية.'],
      ['DRUG-30', 'hospital', 'روشتة أدوية الأنيميا الشهرية (حديد + حمض فوليك).', 98000, 'approved', true, 'موافقة - دواء مزمن ضمن اللائحة.', 2, 2,
        'حديد 100 مجم — قرص يوميًا بعد الأكل لمدة 30 يوم + حمض فوليك 5 مجم قرص يوميًا.'],
    ];

    let reqSeq = 0;
    const requestIds = [];
    for (const [code, providerKey, rec, amount, status, decided, reason, day, decidedDay, resultNote] of requests) {
      reqSeq += 1;
      const s = serviceByCode[code];
      const unitPrice = priceOf(providerKey, code);
      const est = computeClaim({
        invoicePiasters: amount,
        contractPricePiasters: unitPrice,
        patientShareBps: s.patient_share_bps,
        patientShareCapPiasters: s.patient_share_cap_piasters,
        adminFeeBps: s.admin_fee_bps,
      });
      const no = `REQ-${year}-${String(reqSeq).padStart(4, '0')}`;
      const r = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
         unit_price_piasters, patient_share_estimate_piasters, status, decided_by, decided_at, decision_reason,
         result_note, created_by, source, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      no, uid.member, sid[code], pid[providerKey], rec, amount, unitPrice, est.patientShare, status,
      decided ? uid.approvals : null, decidedDay ? daysAgo(decidedDay, 12) : null, reason,
      resultNote || null,
      uid.member, 'member',
      daysAgo(day, 9, 15), decidedDay ? daysAgo(decidedDay, 12) : daysAgo(day, 9, 15));
      requestIds.push({ id: r.lastId, no, code, providerKey, amount, unitPrice, status, resultNote: resultNote || null });
    }

    // ===== طلب مقدّم من مقدم الخدمة نفسه (د. أحمد سمير) =====
    {
      const code = 'PHYSIO-06';
      const s2 = serviceByCode[code];
      const unitPrice = priceOf('drOrtho', code);
      const amount = 125000;
      const est = computeClaim({
        invoicePiasters: amount,
        contractPricePiasters: unitPrice,
        patientShareBps: s2.patient_share_bps,
        patientShareCapPiasters: s2.patient_share_cap_piasters,
        adminFeeBps: s2.admin_fee_bps,
      });
      const no = `REQ-${year}-${String(reqSeq + 1).padStart(4, '0')}`;
      q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
         unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
      no, uid.member, sid[code], pid.drOrtho,
      'تأهيل بعد إصابة الكتف — الطبيب طالب 6 جلسات علاج طبيعي.\nملاحظات مقدم الخدمة: الجلسات هتبدأ الأسبوع الجاي.',
      amount, unitPrice, est.patientShare, uid['doctor.ortho@demo.local'], 'provider', daysAgo(1, 10), daysAgo(1, 10));
    }

    // ===== الموافقات المسبقة =====
    const dayStr = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const chronicReq = requestIds.find((r) => r.code === 'DRUG-30');
    {
      // 1) موافقة مسبقة عادية: علاج طبيعي + استشارة متابعة عند العيادة
      const ins = q.run(db, `INSERT INTO pre_authorizations
        (auth_no, member_id, provider_id, kind, status, valid_from, valid_to, quantity_limit, quantity_used,
         monthly_count, amount_cap_piasters, amount_used_piasters, reason, notes, created_by, created_at, updated_at)
        VALUES (?,?,?,?,'active',?,?,?,0,NULL,?,0,?,?,?,?,?)`,
      'TMP-1', uid.member, pid.hospital, 'standard', dayStr(10), dayStr(-80), 6, 700000,
      'تأهيل بعد إصابة الكتف اليمين — 6 جلسات علاج طبيعي مع استشارة متابعة.',
      'الجلسات مرتين في الأسبوع، والاستشارة بعد الجلسة الرابعة.',
      uid.approvals, daysAgo(10, 11), daysAgo(10, 11));
      q.run(db, 'UPDATE pre_authorizations SET auth_no = ? WHERE id = ?', `PA-${year}-0001`, ins.lastId);
      for (const code of ['PHYSIO-06', 'CONSULT-01']) {
        q.run(db, 'INSERT INTO pre_authorization_services (auth_id, service_id) VALUES (?,?)', ins.lastId, sid[code]);
      }
    }
    {
      // 2) موافقة مزمنة متكررة: صرف دواء الضغط شهريًا لمدة 6 شهور
      const ins = q.run(db, `INSERT INTO pre_authorizations
        (auth_no, member_id, provider_id, kind, status, valid_from, valid_to, quantity_limit, quantity_used,
         monthly_count, amount_cap_piasters, amount_used_piasters, reason, notes, created_by, created_at, updated_at)
        VALUES (?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?)`,
      'TMP-2', uid.member, pid.clinic, 'chronic', dayStr(30), dayStr(-150), 6, 1, 1, 570000, 95000,
      'علاج مزمن لارتفاع ضغط الدم — صرف شهري منتظم لمدة 6 شهور.',
      'الجرعة ثابتة، ومراجعة الطبيب بعد الصرف الثالث.',
      uid.approvals, daysAgo(30, 10), daysAgo(2, 10));
      q.run(db, 'UPDATE pre_authorizations SET auth_no = ? WHERE id = ?', `PA-${year}-0002`, ins.lastId);
      q.run(db, 'INSERT INTO pre_authorization_services (auth_id, service_id) VALUES (?,?)', ins.lastId, sid['DRUG-30']);
      // ربط صرف الشهر الأول بالطلب المعتمد الموجود
      if (chronicReq) {
        q.run(db, 'UPDATE approval_requests SET pre_auth_id = ? WHERE id = ?', ins.lastId, chronicReq.id);
      }
    }

    // ===== أكواد الخدمات والكشوف الإلكترونية =====
    requestIds.forEach((r, i) => {
      q.run(db, 'UPDATE approval_requests SET service_code = ? WHERE id = ?',
        `SVC-${year}-${String(i + 1).padStart(4, '0')}`, r.id);
    });

    // كشف في المستشفى (رنين على المخ) وكشف في العيادة (دواء مزمن + استشارة)
    const visitSeed = [
      {
        no: 1, providerKey: 'hospital', day: 2, indexes: [0],
        complaint: 'صداع مزمن مع دوخة من 3 أسابيع.',
        diagnosis: 'صداع مزمن — محتاج استبعاد مشكلة في الأوعية الدموية.',
        plan: 'رنين مغناطيسي على المخ بالصبغة، ومتابعة بعد النتيجة.',
        notes: 'المشترك بيعاني من حساسية ضد الصبغة؟ لا.',
      },
      {
        no: 3, providerKey: 'hospital', day: 2, indexes: [11, 12, 13],
        complaint: 'صداع مستمر ودوخة مع تعب عام من أسبوعين.',
        diagnosis: 'أنيميا بسيطة مع صداع توتري — محتاج صورة دم ورنين للمخ.',
        plan: 'صورة دم كاملة + رنين على المخ + أدوية الأنيميا لمدة شهر، ومتابعة بعد النتيجة.',
        notes: 'كشف عرض المساعدين: تحاليل وأشعة وروشتة على نفس الكشف.',
      },
      {
        no: 2, providerKey: 'clinic', day: 12, indexes: [5, 6],
        complaint: 'متابعة ضغط الدم وصداع خفيف.',
        diagnosis: 'ارتفاع ضغط الدم المزمن — مستقر على العلاج الحالي.',
        plan: 'صرف أدوية الضغط الشهرية + استشارة باطنة للمتابعة.',
        notes: 'المتابعة الجاية بعد شهر مع تحليل صورة دم.',
      },
    ];
    for (const v of visitSeed) {
      const visitNo = `VIS-${year}-${String(v.no).padStart(4, '0')}`;
      const ins = q.run(db, `INSERT INTO visits
        (visit_no, member_id, provider_id, doctor_id, visit_date, complaint, diagnosis, plan, notes, status, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?, 'open', ?, ?, ?)`,
      visitNo, uid.member, pid[v.providerKey], null,
      new Date(Date.now() - v.day * 86400000).toISOString().slice(0, 10),
      v.complaint, v.diagnosis, v.plan, v.notes, uid[v.providerKey === 'hospital' ? 'hospital@demo.local' : 'doctor.internal@demo.local'],
      daysAgo(v.day, 9), daysAgo(v.day, 9));
      for (const idx of v.indexes) {
        if (requestIds[idx]) {
          q.run(db, 'UPDATE approval_requests SET visit_id = ? WHERE id = ?', ins.lastId, requestIds[idx].id);
        }
      }
    }

    // أي طلب لسه من غير كود خدمة (زي الطلب اللي قدّمه مقدم الخدمة) بياخد كود
    const noCode = q.all(db, 'SELECT id FROM approval_requests WHERE service_code IS NULL ORDER BY id');
    noCode.forEach((row, i) => {
      q.run(db, 'UPDATE approval_requests SET service_code = ? WHERE id = ?',
        `SVC-${year}-${String(requestIds.length + i + 1).padStart(4, '0')}`, row.id);
    });

    // ===== كتالوج الأدوية =====
    // [code, trade, ingredient, form, strength, publicPrice, contractPrice, shareBps, cap]
    // [code, trade, ingredient, form, strength, unitLabel, packSize, packType, dropsPerMl, publicPrice, contractPrice, shareBps, cap]
    const drugSeed = [
      ['DRG-0001', 'كونكور 5 مجم', 'بيسوبرولول فومارات', 'أقراص', '5 مجم', 'قرص', 30, 'علبة', null, 4500, 3600, 1500, 2000],
      ['DRG-0002', 'جلوكوفاج 500 مجم', 'ميتفورمين هيدروكلوريد', 'أقراص', '500 مجم', 'قرص', 30, 'علبة', null, 3200, 2500, 1500, 1500],
      ['DRG-0003', 'أموكسيل 500 مجم', 'أموكسيسيلين', 'كبسولات', '500 مجم', 'كبسولة', 12, 'شريط', null, 6000, 4800, 2000, 2000],
      ['DRG-0004', 'بروفين 400 مجم', 'إيبوبروفين', 'أقراص', '400 مجم', 'قرص', 20, 'شريط', null, 2800, 2200, 2500, 1000],
      ['DRG-0005', 'فنتولين بخاخ', 'سالبوتامول', 'بخاخ', '100 ميكروجرام', 'جرعة', 200, 'علبة', null, 8500, 6800, 1500, 2000],
      ['DRG-0006', 'لوسك 20 مجم', 'أوميبرازول', 'كبسولات', '20 مجم', 'كبسولة', 14, 'علبة', null, 5200, 4100, 2000, 1500],
      ['DRG-0007', 'زيرتك 10 مجم', 'سيتريزين هيدروكلوريد', 'أقراص', '10 مجم', 'قرص', 10, 'شريط', null, 3000, 2400, 2500, 1000],
      ['DRG-0008', 'أوجمنتين 1 جم', 'أموكسيسيلين + كلافولانيك', 'أقراص', '1 جم', 'قرص', 14, 'علبة', null, 11500, 9200, 2000, 2500],
      ['DRG-0009', 'توبتيك قطرة عين', 'توبراميسين', 'قطرة عين', '0.3%', 'قطرة', 5, 'زجاجة', 20, 4200, 3400, 2000, 1200],
      ['DRG-0010', 'أوجمنتين شراب', 'أموكسيسيلين + كلافولانيك', 'شراب', '457 مجم/5 مل', 'مل', 100, 'زجاجة', null, 9500, 7600, 2000, 2000],
    ];
    const did = {};
    for (const [code, trade, ingredient, form, strength, unitLabel, packSize, packType, dropsPerMl,
      publicPrice, contractPrice, shareBps, cap] of drugSeed) {
      const r = q.run(db, `INSERT INTO drugs
        (code, trade_name, active_ingredient, form, strength, unit_label, pack_size, pack_type, drops_per_ml,
         public_price_piasters, contract_price_piasters, patient_share_bps, patient_share_cap_piasters, chronic)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      code, trade, ingredient, form, strength, unitLabel, packSize, packType, dropsPerMl,
      publicPrice, contractPrice, shareBps, cap,
      ['DRG-0001', 'DRG-0002', 'DRG-0005'].includes(code) ? 1 : 0);
      did[code] = r.lastId;
    }

    // ===== المطالبات الناتجة عن الطلبات المعتمدة =====
    const approved = requestIds.filter((x) => x.status === 'approved');
    const claimsSeed = [
      // [requestIndex, invoiceNo, invoiceAmount, paidAmount, status, reason, day]
      [0, null, null, 0, 'received', null, 3],
      [1, 'INV-' + year + '-0731', 97000, 0, 'calculated', null, 11],
      [2, 'INV-' + year + '-0698', 42000, 6000, 'partially_paid', null, 15],
      [3, 'INV-' + year + '-0512', 355000, 0, 'paid', null, 21],
      [4, 'INV-' + year + '-0433', 1750000, 0, 'rejected', 'الفاتورة مش موقعة ومختومة من المستشفى، ومبلغها أعلى من سعر التعاقد المعتمد للحالة الطارئة.', 25],
      [5, 'INV-' + year + '-0488', 43000, 0, 'calculated', null, 4],
      // كشف عرض المساعدين
      [6, 'INV-' + year + '-0801', 18000, 0, 'calculated', null, 2],
      [7, 'INV-' + year + '-0802', 390000, 0, 'calculated', null, 2],
      [8, 'INV-' + year + '-0803', 98000, 0, 'calculated', null, 2],
    ];

    let claimSeq = 0;
    const claimIds = [];
    for (const [idx, invoiceNo, invoiceAmount, paid, status, reason, day] of claimsSeed) {
      const reqRow = approved[idx];
      const s = serviceByCode[reqRow.code];
      claimSeq += 1;
      const claimNo = `CLM-${year}-${String(claimSeq).padStart(4, '0')}`;
      let calc = { billable: null, discount: 0, adminFee: 0, patientShare: 0, netPayable: 0 };
      if (invoiceAmount) {
        calc = computeClaim({
          invoicePiasters: invoiceAmount,
          contractPricePiasters: reqRow.unitPrice,
          patientShareBps: s.patient_share_bps,
          patientShareCapPiasters: s.patient_share_cap_piasters,
          adminFeeBps: s.admin_fee_bps,
        });
      }
      const net = calc.netPayable || 0;
      const paidAmount = status === 'paid' ? net : paid;
      const r = q.run(db, `INSERT INTO claims
        (claim_no, approval_request_id, member_id, provider_id, service_id, status, invoice_no,
         invoice_amount_piasters, unit_price_piasters, billable_piasters, discount_piasters, admin_fee_piasters,
         patient_share_piasters, net_payable_piasters, paid_piasters, rejection_reason,
         calculated_by, calculated_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      claimNo, reqRow.id, uid.member, pid[reqRow.providerKey], sid[reqRow.code], status, invoiceNo,
      invoiceAmount, reqRow.unitPrice, calc.billable, calc.discount, calc.adminFee, calc.patientShare, net, paidAmount,
      reason, invoiceAmount ? uid.claims : null, invoiceAmount ? daysAgo(day, 13) : null,
      daysAgo(day, 11), daysAgo(day, 13));

      if (paidAmount > 0) {
        q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, created_by, created_at)
                   VALUES (?,?,?,?,?,?,?)`,
        r.lastId, paidAmount, 'bank_transfer', 'TRF-' + String(8000 + r.lastId), status === 'paid' ? 'سداد كامل' : 'سداد جزئي', uid.claims, daysAgo(Math.max(0, day - 2), 14));
      }
      claimIds.push({ id: r.lastId, providerKey: reqRow.providerKey });
    }

    // ===== باتش تقديم مطالبات من مقدم الخدمة (العيادة) =====
    const clinicClaims = claimIds.filter((c) => c.providerKey === 'clinic').slice(0, 2);
    if (clinicClaims.length) {
      const batchNo = `BT-${year}-0001`;
      const b = q.run(db, `INSERT INTO claim_batches (batch_no, provider_id, note, created_by, created_at)
                           VALUES (?,?,?,?,?)`,
      batchNo, pid.clinic, 'مطالبات الأسبوع الأول من الشهر', uid['doctor.internal@demo.local'], daysAgo(3, 12));
      clinicClaims.forEach((c, i) => {
        q.run(db, 'UPDATE claims SET batch_id = ?, batch_position = ?, invoice_no = ? WHERE id = ?',
          b.lastId, i + 1, `${batchNo}-${String(i + 1).padStart(2, '0')}`, c.id);
      });
    }

    // ===== صرف أدوية تجريبي =====
    {
      const chronicAuth = q.get(db, "SELECT * FROM pre_authorizations WHERE kind = 'chronic' ORDER BY id LIMIT 1");
      const drugs = q.all(db, "SELECT * FROM drugs WHERE code IN ('DRG-0001','DRG-0002') ORDER BY code");
      if (drugs.length) {
        dispenseDrugs(db, {
          member: { id: uid.member, full_name: 'منى إبراهيم', employee_no: 'EMP-1001', email: 'member@demo.local' },
          pharmacyId: pid.pharmacy,
          pharmacistId: uid['pharmacy@demo.local'],
          lines: drugs.map((drug) => ({ drug, dosePerIntake: 1, timesPerDay: 1, days: 30 })),
          preAuthId: chronicAuth ? chronicAuth.id : null,
          note: 'صرف شهري لأدوية الضغط والسكر',
        });
      }
    }

    // ===== الوثائق =====
    const reqRows = q.all(db, 'SELECT id, request_no, status FROM approval_requests ORDER BY id');
    const claimRows = q.all(db, 'SELECT id, claim_no, provider_id FROM claims ORDER BY id');
    const docSeed = [
      ['request', reqRows[0].id, 'imaging', 'تقرير أشعة مقطعية على المخ', 'received', 'DOC-' + year + '-1001', 'مرفوع من المشترك', 2, 1],
      ['request', reqRows[0].id, 'medical_report', 'تقرير الطبيب المعالج', 'requested', null, 'مطلوب قبل القرار', 1, null],
      ['request', reqRows[2].id, 'medical_report', 'تقرير الطبيب المعالج', 'received', 'DOC-' + year + '-1002', null, 6, 5],
      ['request', reqRows[2].id, 'lab_result', 'تحاليل صورة الدم', 'accepted', 'DOC-' + year + '-1003', 'مطابق للمطلوب', 6, 4],
      ['claim', claimRows[1].id, 'invoice', 'فاتورة المستشفى', 'received', 'INV-' + year + '-0731', 'بانتظار المراجعة المالية', 11, 11],
      ['claim', claimRows[2].id, 'invoice', 'فاتورة العيادة', 'accepted', 'INV-' + year + '-0698', null, 15, 14],
      ['claim', claimRows[3].id, 'invoice', 'فاتورة الرنين المغناطيسي', 'accepted', 'INV-' + year + '-0512', null, 21, 20],
    ];
    for (const [entityType, entityId, docType, title, status, reference, note, reqDay, upDay] of docSeed) {
      q.run(db, `INSERT INTO documents
        (entity_type, entity_id, doc_type, title, status, reference, note,
         requested_by, requested_at, uploaded_by, uploaded_at, reviewed_by, reviewed_at, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      entityType, entityId, docType, title, status, reference, note,
      uid.approvals, daysAgo(reqDay, 10), upDay ? uid.member : null, upDay ? daysAgo(upDay, 11) : null,
      status === 'accepted' ? uid.claims : null, status === 'accepted' ? daysAgo(Math.max(0, upDay - 1), 12) : null,
      daysAgo(reqDay, 10));
    }

    // ===== مواعيد ومساعد الحساب =====
    const nextWeek = new Date();
    nextWeek.setUTCDate(nextWeek.getUTCDate() + 5);
    const apptDate = nextWeek.toISOString().slice(0, 10) + ' 11:00';
    q.run(db, `INSERT INTO appointments (member_id, provider_id, service_id, scheduled_at, status, note, created_by, created_at)
               VALUES (?,?,?,?, 'booked', ?, ?, ?)`,
    uid.member, pid.drOrtho, sid['CONSULT-01'], apptDate, 'متابعة نتيجة الأشعة', uid.member, daysAgo(1, 12));

    // محادثة بين مساعد المشترك ومساعد المستشفى (نفس المحادثة من الجهتين)
    const peerMember = q.run(db, `INSERT INTO assistant_threads (owner_user_id, peer_user_id, kind, title, created_at, updated_at)
                                  VALUES (?,?, 'peer', ?, ?, ?)`,
    uid.member, uid['hospital@demo.local'], 'محادثة مع مساعد إدارة مستشفى النيل', daysAgo(2, 10), daysAgo(2, 10));
    const peerHospital = q.run(db, `INSERT INTO assistant_threads (owner_user_id, peer_user_id, kind, title, created_at, updated_at)
                                    VALUES (?,?, 'peer', ?, ?, ?)`,
    uid['hospital@demo.local'], uid.member, 'محادثة مع مساعد منى إبراهيم', daysAgo(2, 10), daysAgo(2, 10));

    const peerBody = 'ابعت نتائج أشعة الرنين للدكتور بخصوص الطلب REQ-' + year + '-0001. بخصوص الطلب REQ-' + year + '-0001 (رنين مغناطيسي على المخ) — النتائج المرفقة: تقرير أشعة مقطعية على المخ.';
    const peerReply = 'استلمت رسالة منى إبراهيم. هتتراجع مع ملف الطلب، وأي تحديث هيوصلك هنا وفي حسابك.';
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerMember.lastId, 'user', 'ابعت نتائج أشعة الرنين للدكتور بخصوص الطلب REQ-' + year + '-0001', null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerMember.lastId, 'peer', peerBody, null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerMember.lastId, 'assistant', peerReply, null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerHospital.lastId, 'peer', peerBody, null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerHospital.lastId, 'assistant', peerReply, null, daysAgo(2, 10));

    // ===== دفعة سداد مجمعة لمستشفى النيل =====
    const hospitalPayments = q.all(db, `SELECT pm.id, pm.amount_piasters FROM payments pm
                                        JOIN claims c ON c.id = pm.claim_id WHERE c.provider_id = ?`, pid.hospital);
    if (hospitalPayments.length) {
      const total = hospitalPayments.reduce((sum, p) => sum + Number(p.amount_piasters), 0);
      const batch = q.run(db, `INSERT INTO payment_batches
        (batch_no, provider_id, method, reference, note, total_piasters, claims_count, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
      'TMP-BATCH', pid.hospital, 'bank_transfer', 'TRF-BATCH-' + year, 'دفعة سداد مستحقات', total,
      hospitalPayments.length, uid.claims, daysAgo(2, 14));
      q.run(db, 'UPDATE payment_batches SET batch_no = ? WHERE id = ?',
        `PAY-${year}-${String(batch.lastId).padStart(4, '0')}`, batch.lastId);
      for (const p of hospitalPayments) {
        q.run(db, 'UPDATE payments SET batch_id = ? WHERE id = ?', batch.lastId, p.id);
      }
    }

    // ===== إشعارات وهمية =====
    const notifications = [
      [uid.approvals, 'طلب موافقة جديد', 'منى إبراهيم قدّمت طلب REQ-' + year + '-0001 — رنين مغناطيسي على المخ.', '/approvals'],
      [uid.claims, 'مطالبة جديدة من موافقة', 'المطالبة CLM-' + year + '-0001 وصلت من الطلب REQ-' + year + '-0005.', '/claims'],
      [uid.member, 'تم حساب مطالبتك', 'تحمّلك المطلوب دفعه لمقدم الخدمة على مطالبة الروشتة الشهرية.', '/member/claims'],
      [uid.admin, 'مرحبًا بك', 'دي بيانات وهمية للتجربة. راجع صفحة المستخدمين قبل أي استخدام حقيقي.', '/admin/users'],
      [uid['hospital@demo.local'], 'طلب موافقة جديد لمستشفاك', 'فيه طلب جديد على رنين مغناطيسي — راجعه من بوابة مقدم الخدمة.', '/portal/requests'],
      [uid['doctor.ortho@demo.local'], 'طلب موافقة جديد', 'طلب استشارة عظام جديد في انتظار قرار الموافقات.', '/portal/requests'],
    ];
    for (const [userId, title, body, link] of notifications) {
      q.run(db, 'INSERT INTO notifications (user_id, title, body, link, created_at) VALUES (?,?,?,?,?)',
        userId, title, body, link, daysAgo(1, 9));
    }

    q.run(db, 'INSERT INTO audit_events (actor_id, action, entity, details, created_at) VALUES (?,?,?,?,?)',
      uid.admin, 'seed.loaded', 'system', JSON.stringify({ note: 'بيانات وهمية للتجربة' }), daysAgo(30, 8));
  });

  return { seeded: true };
}

export function wipe(db) {
  tx(db, () => {
    for (const t of ['dispense_items', 'dispenses', 'drugs', 'claim_batches', 'visits', 'pre_authorization_services', 'pre_authorizations', 'appointments', 'assistant_messages', 'assistant_threads', 'documents', 'payments', 'payment_batches', 'claims', 'approval_requests', 'notifications', 'sessions', 'audit_events', 'price_list_items', 'services', 'users', 'providers']) {
      db.exec(`DELETE FROM ${t};`);
    }
    db.exec("DELETE FROM sqlite_sequence WHERE name IN ('dispense_items','dispenses','drugs','claim_batches','visits','pre_authorization_services','pre_authorizations','appointments','assistant_messages','assistant_threads','documents','payments','payment_batches','claims','approval_requests','notifications','sessions','audit_events','price_list_items','services','users','providers');");
  });
}

// التشغيل المباشر: node src/db/seed.js [--reset]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  migrate(db);
  if (process.argv.includes('--reset')) {
    wipe(db);
    console.log('تم حذف البيانات القديمة.');
  }
  const res = await seed(db, { password: config.seedPassword, providerPassword: config.seedProviderPassword });
  console.log(res.seeded ? 'تم تحميل البيانات الوهمية.' : 'قاعدة البيانات فيها بيانات بالفعل - استخدم --reset لإعادة التحميل.');
  db.close();
}
