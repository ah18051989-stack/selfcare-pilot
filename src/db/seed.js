// بيانات وهمية بالكامل - مفيش أي بيانات حقيقية هنا.
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { q, tx, isEmpty, openDb, migrate } from './index.js';
import { computeClaim } from '../lib/money.js';
import { loadConfig } from '../config.js';

const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const daysAgo = (n, hour = 10, minute = 0) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(hour, minute, 0, 0);
  return iso(d);
};
const year = new Date().getUTCFullYear();

export async function seed(db, { password = 'Pilot@12345' } = {}) {
  if (!isEmpty(db)) return { seeded: false };

  const hash = await bcrypt.hash(password, 10);

  tx(db, () => {
    // ===== المستخدمون (4) =====
    const users = [
      ['admin@demo.local', 'محمود عبد الحميد', 'admin', null],
      ['approvals@demo.local', 'د. هالة سامي', 'approvals', null],
      ['claims@demo.local', 'كريم فؤاد', 'claims', null],
      ['member@demo.local', 'منى إبراهيم', 'member', 'EMP-1001'],
    ];
    const uid = {};
    for (const [mail, name, role, emp] of users) {
      const r = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, created_at)
                           VALUES (?,?,?,?,?,?)`, mail, hash, name, role, emp, daysAgo(30, 8));
      uid[role] = r.lastId;
    }

    // ===== مقدمو الخدمة (3) =====
    const providers = [
      ['مستشفى النيل التخصصي', 'hospital', 'القاهرة'],
      ['عيادات الشفاء التخصصية', 'clinic', 'القاهرة'],
      ['معمل النور للتحاليل', 'lab', 'الجيزة'],
    ];
    const pid = {};
    for (const [name, type, city] of providers) {
      const r = q.run(db, 'INSERT INTO providers (name, type, city) VALUES (?,?,?)', name, type, city);
      pid[type] = r.lastId;
    }

    // ===== الخدمات (6) =====
    // [code, name, category, contract_price, share%, cap, admin%]
    const services = [
      ['CONSULT-01', 'استشارة تخصصية', 'عيادات خارجية', 40000, 2000, 10000, 500],
      ['LAB-CBC', 'صورة دم كاملة (CBC)', 'تحاليل', 15000, 1000, 5000, 500],
      ['RAD-MRI', 'رنين مغناطيسي على المخ', 'أشعة', 350000, 2000, 50000, 500],
      ['SURG-APP', 'استئصال الزائدة الدودية', 'عمليات', 1800000, 1000, 150000, 300],
      ['DRUG-30', 'روشتة أدوية شهرية (مزمن)', 'أدوية', 90000, 1500, 15000, 200],
      ['PHYSIO-06', 'علاج طبيعي - 6 جلسات', 'علاج طبيعي', 120000, 2500, 20000, 500],
    ];
    const sid = {};
    for (const [code, name, category, price, shareBps, cap, adminBps] of services) {
      const r = q.run(db, `INSERT INTO services
        (code, name, category, contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps)
        VALUES (?,?,?,?,?,?,?)`, code, name, category, price, shareBps, cap, adminBps);
      sid[code] = r.lastId;
    }

    const serviceById = Object.fromEntries(Object.entries(sid).map(([code, id]) => [id, {
      contract_price_piasters: services.find((s) => s[0] === code)[3],
      patient_share_bps: services.find((s) => s[0] === code)[4],
      patient_share_cap_piasters: services.find((s) => s[0] === code)[5],
      admin_fee_bps: services.find((s) => s[0] === code)[6],
      name: services.find((s) => s[0] === code)[1],
    }]));

    // ===== طلبات الموافقة (5 أساسية بحالات مختلفة + 4 إضافية معتمدة لتغطية حالات المطالبات) =====
    const requests = [
      // [seq, service, provider, rec, amount, status, decided, reason, createdAtDay, decidedDay]
      [1, 'RAD-MRI', 'hospital', 'صداع مزمن مع دوخة من 3 أسابيع، الطبيب طالب رنين على المخ لاستبعاد أي مشكلة في الأوعية.', 380000, 'pending', false, null, 2, null],
      [2, 'CONSULT-01', 'clinic', 'ألم متكرر في الركبة اليمنى بعد مجهود، محتاج استشارة عظام.', 45000, 'pending', false, null, 1, null],
      [3, 'SURG-APP', 'hospital', 'ألم حاد في الجانب الأيمن أسفل البطن مع حرارة، التشخيص المبدئي التهاب زائدة حاد.', 2000000, 'documents_requested', true, 'مطلوب تقرير الطبيب المعالج + تقرير الأشعة المقطعية + تحاليل صورة الدم قبل القرار.', 6, 5],
      [4, 'PHYSIO-06', 'clinic', 'جلسات علاج طبيعي بعد إصابة رياضية في الكتف.', 130000, 'rejected', true, 'الخدمة غير مشمولة في لائحة العلاج لهذه الفئة، وممكن إعادة التقديم بعد تحديث التقرير الطبي.', 9, 8],
      [5, 'LAB-CBC', 'lab', 'متابعة دورية لصورة الدم بسبب أنيميا مزمنة.', 15000, 'approved', true, 'موافقة - الحالة مستوفية لشروط اللائحة.', 4, 3],
      [6, 'DRUG-30', 'clinic', 'روشتة أدوية الضغط الشهري، 3 أصناف مزمنة.', 95000, 'approved', true, 'موافقة - دواء مزمن ضمن اللائحة.', 12, 11],
      [7, 'CONSULT-01', 'clinic', 'استشارة باطنة عامة مع متابعة نتائج التحاليل.', 40000, 'approved', true, 'موافقة.', 16, 15],
      [8, 'RAD-MRI', 'hospital', 'رنين على الفقرات القطنية بسبب ألم أسفل الظهر ممتد للساق.', 360000, 'approved', true, 'موافقة - بعد مراجعة تقرير الطبيب.', 22, 21],
      [9, 'SURG-APP', 'hospital', 'عملية استئصال الزائدة - حالة طارئة تمت بالفعل.', 1750000, 'approved', true, 'موافقة استثنائية - حالة طارئة.', 26, 25],
    ];

    let reqSeq = 0;
    const requestIds = [];
    for (const [seq, svc, prov, rec, amount, status, decided, reason, day, decidedDay] of requests) {
      reqSeq += 1;
      const s = serviceById[sid[svc]];
      const est = computeClaim({
        invoicePiasters: amount,
        contractPricePiasters: s.contract_price_piasters,
        patientShareBps: s.patient_share_bps,
        patientShareCapPiasters: s.patient_share_cap_piasters,
        adminFeeBps: s.admin_fee_bps,
      });
      const no = `REQ-${year}-${String(reqSeq).padStart(4, '0')}`;
      const r = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
         patient_share_estimate_piasters, status, decided_by, decided_at, decision_reason, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      no, uid.member, sid[svc], pid[prov], rec, amount, est.patientShare, status,
      decided ? uid.approvals : null, decidedDay ? daysAgo(decidedDay, 12) : null, reason,
      daysAgo(day, 9, 15), decidedDay ? daysAgo(decidedDay, 12) : daysAgo(day, 9, 15));
      requestIds.push({ id: r.lastId, no, svc, prov, amount, status });
    }

    // ===== المطالبات الناتجة عن الطلبات المعتمدة =====
    const approved = requestIds.filter((x) => x.status === 'approved');
    let claimSeq = 0;
    const claimsSeed = [
      // [requestIndex, invoiceNo, invoiceAmount, paidAmount, status, reason, day]
      [0, null, null, 0, 'received', null, 3], // من الطلب 5 - لسه بانتظار التسعير
      [1, 'INV-2026-0731', 97000, 0, 'calculated', null, 11],
      [2, 'INV-2026-0698', 42000, 6000, 'partially_paid', null, 15],
      [3, 'INV-2026-0512', 355000, 0, 'paid', null, 21],
      [4, 'INV-2026-0433', 1750000, 0, 'rejected', 'الفاتورة مش موقعة ومختومة من المستشفى، ومبلغها أعلى من سعر التعاقد المعتمد للحالة الطارئة.', 25],
    ];

    for (const [idx, invoiceNo, invoiceAmount, paid, status, reason, day] of claimsSeed) {
      const reqRow = approved[idx];
      claimSeq += 1;
      const s = serviceById[sid[reqRow.svc]];
      const claimNo = `CLM-${year}-${String(claimSeq).padStart(4, '0')}`;
      let calc = { billable: null, discount: 0, adminFee: 0, patientShare: 0, netPayable: 0 };
      if (invoiceAmount) {
        calc = computeClaim({
          invoicePiasters: invoiceAmount,
          contractPricePiasters: s.contract_price_piasters,
          patientShareBps: s.patient_share_bps,
          patientShareCapPiasters: s.patient_share_cap_piasters,
          adminFeeBps: s.admin_fee_bps,
        });
      }
      const net = calc.netPayable || 0;
      const paidAmount = status === 'paid' ? net : paid;
      const r = q.run(db, `INSERT INTO claims
        (claim_no, approval_request_id, member_id, provider_id, service_id, status, invoice_no,
         invoice_amount_piasters, billable_piasters, discount_piasters, admin_fee_piasters,
         patient_share_piasters, net_payable_piasters, paid_piasters, rejection_reason,
         calculated_by, calculated_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      claimNo, reqRow.id, uid.member, pid[reqRow.prov], sid[reqRow.svc], status, invoiceNo,
      invoiceAmount, calc.billable, calc.discount, calc.adminFee, calc.patientShare, net, paidAmount,
      reason, invoiceAmount ? uid.claims : null, invoiceAmount ? daysAgo(day, 13) : null,
      daysAgo(day, 11), daysAgo(day, 13));

      if (paidAmount > 0) {
        q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, created_by, created_at)
                   VALUES (?,?,?,?,?,?,?)`,
        r.lastId, paidAmount, 'bank_transfer', 'TRF-' + String(8000 + r.lastId), status === 'paid' ? 'سداد كامل' : 'سداد جزئي', uid.claims, daysAgo(Math.max(0, day - 2), 14));
      }
    }

    // ===== إشعارات وهمية =====
    const notifications = [
      [uid.approvals, 'طلب موافقة جديد', 'منى إبراهيم قدّمت طلب REQ-' + year + '-0001 — رنين مغناطيسي على المخ.', '/approvals'],
      [uid.claims, 'مطالبة جديدة من موافقة', 'المطالبة CLM-' + year + '-0001 وصلت من الطلب REQ-' + year + '-0005.', '/claims'],
      [uid.member, 'تم حساب مطالبتك', 'تحمّلك المطلوب دفعه لمقدم الخدمة على مطالبة الروشتة الشهرية.', '/member/claims'],
      [uid.admin, 'مرحبًا بك', 'دي بيانات وهمية للتجربة. راجع تبويب المستخدمين قبل أي استخدام حقيقي.', '/admin'],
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
    for (const t of ['payments', 'claims', 'approval_requests', 'notifications', 'sessions', 'audit_events', 'services', 'providers', 'users']) {
      db.exec(`DELETE FROM ${t};`);
    }
    db.exec("DELETE FROM sqlite_sequence WHERE name IN ('payments','claims','approval_requests','notifications','sessions','audit_events','services','providers','users');");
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
  const res = await seed(db, { password: config.seedPassword });
  console.log(res.seeded ? 'تم تحميل البيانات الوهمية.' : 'قاعدة البيانات فيها بيانات بالفعل - استخدم --reset لإعادة التحميل.');
  db.close();
}
