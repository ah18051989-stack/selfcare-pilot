// Demo data only — no real data here.
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { q, tx, isEmpty, openDb, migrate, wipeTables } from './index.js';
import { computeClaim } from '../lib/money.js';
import { allowedCategories } from '../lib/pricing.js';
import { loadConfig } from '../config.js';
import { dispenseDrugs } from '../lib/dispense.js';
import { loadIcd10 } from './icd10.js';
import { copayBpsForService } from '../lib/program-limits.js';
import { seedDemoVolume } from './seed-demo.js';

const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const daysAgo = (n, hour = 10, minute = 0) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(hour, minute, 0, 0);
  return iso(d);
};
const year = new Date().getUTCFullYear();

// أسماء الخدمات بالعربي — بتظهر في الواجهة العربية، والاسم الإنجليزي بيفضل للكود الفني
const AR_SERVICE_NAMES = {
  'CONSULT-01': 'كشف تخصصي',
  'LAB-CBC': 'صورة دم كاملة (CBC)',
  'RAD-MRI': 'رنين مغناطيسي على المخ',
  'SURG-APP': 'استئصال الزائدة الدودية',
  'DRUG-30': 'روشتة شهرية للأمراض المزمنة',
  'PHYSIO-06': 'علاج طبيعي — 6 جلسات',
  'OBGYN-US': 'سونار نساء وتوليد',
  'IMMUNO-01': 'جلسة علاج مناعي',
  'DENT-FILL': 'حشو أسنان',
  'DENT-EXT': 'خلع سن',
  'DENT-RCT': 'علاج عصب سن',
  'DENT-CROWN': 'تاج سن',
};

export async function seed(db, { password = 'Pilot@12345', providerPassword = 'Provider@2026' } = {}) {
  if (!isEmpty(db)) return { seeded: false };

  const hash = await bcrypt.hash(password, 10);
  const providerHash = await bcrypt.hash(providerPassword, 10);

  tx(db, () => {
    // ===== Providers (medical network) =====
    // [key, name, type, city, parentKey, specialty]
    const providers = [
      ['hospital', 'Nile Specialist Hospital', 'hospital', 'Cairo', null, null],
      ['clinic', 'Al-Shifa Specialist Clinics', 'clinic', 'Cairo', null, null],
      ['lab', 'Al-Nour Lab', 'lab', 'Giza', null, null],
      ['scan', 'Al-Shorouk Imaging Centre', 'scan', 'Cairo', null, null],
      ['drOrtho', 'Dr. Ahmed Samir', 'doctor', 'Cairo', 'hospital', 'Consultant orthopedic surgeon'],
      ['drInternal', 'Dr. Mona Fathy', 'doctor', 'Cairo', 'hospital', 'Consultant internal medicine'],
      ['pharmacy', 'Nile Pharmacies — Maadi branch', 'pharmacy', 'Cairo', null, null],
      // مركز أسنان: خدمات الأسنان بتظهر عنده هو بس
      ['dental', 'Cairo Dental Centre', 'clinic', 'Cairo', null, 'Dentistry'],
    ];
    // ===== Specialties (fixed list) =====
    const specialties = [
      'Orthopedics', 'Internal Medicine', 'Pediatrics', 'Cardiology', 'Dermatology', 'ENT',
      'Ophthalmology', 'OB/GYN', 'General Surgery', 'Neurology', 'Psychiatry', 'Urology',
      'Physiotherapy', 'Radiology', 'Lab Medicine', 'General Practice', 'Dentistry',
    ];
    const specId = {};
    for (const name of specialties) {
      const r = q.run(db, 'INSERT INTO specialties (name) VALUES (?)', name);
      specId[name] = r.lastId;
    }

    const pid = {};
    const doctorSpecialty = {
      drOrtho: 'Orthopedics',
      drInternal: 'Internal Medicine',
    };
    for (const [key, name, type, city, parentKey, specialty] of providers) {
      const r = q.run(db, `INSERT INTO providers (name, type, city, parent_id, specialty, specialty_id, created_at)
                           VALUES (?,?,?,?,?,?,?)`,
      name, type, city, parentKey ? pid[parentKey] : null, specialty,
      doctorSpecialty[key] ? specId[doctorSpecialty[key]] : null, daysAgo(90, 9));
      pid[key] = r.lastId;
    }

    // ===== Users =====
    const users = [
      ['admin@demo.local', 'Mahmoud Abdel Hamid', 'admin', null, null, hash],
      // الحساب الرئيسي اللي المستخدم بيختبر منه كل حاجة
      ['ahmed@demo.local', 'أحمد حسني', 'admin', null, null, hash],
      ['approvals@demo.local', 'Dr. Hala Samy', 'approvals', null, null, hash],
      ['claims@demo.local', 'Karim Fouad', 'claims', null, null, hash],
      ['member@demo.local', 'Mona Ibrahim', 'member', 'EMP-1001', null, hash],
      ['hospital@demo.local', 'Nile Hospital administration', 'provider', null, pid.hospital, providerHash],
      ['doctor.ortho@demo.local', 'Dr. Ahmed Samir', 'provider', null, pid.drOrtho, providerHash],
      ['doctor.internal@demo.local', 'Dr. Mona Fathy', 'provider', null, pid.drInternal, providerHash],
      ['pharmacy@demo.local', 'Mohamed Saber', 'provider', null, pid.pharmacy, providerHash],
      ['policy@demo.local', 'Nadia Kamal', 'policy_owner', null, null, hash],
    ];
    const uid = {};
    for (const [mail, name, role, emp, providerId, hashValue] of users) {
      const r = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, provider_id, locale, created_at)
                           VALUES (?,?,?,?,?,?,?,?)`, mail, hashValue, name, role, emp, providerId, 'en', daysAgo(30, 8));
      uid[role] = uid[role] || r.lastId;
      uid[mail] = r.lastId;
    }

    // ===== Company, policy and contract =====
    const companyIns = q.run(db, `INSERT INTO companies (name, code, contact_email, phone, created_at)
                                  VALUES (?,?,?,?,?)`,
    'Nile Industries', 'NILE', 'hr@nile-industries.example', '+20 100 000 0000', daysAgo(200, 9));
    const policyIns = q.run(db, `INSERT INTO policies
      (company_id, policy_no, name, start_date, end_date, term_months, auto_renew, status, pool_piasters, pool_used_piasters, notes, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?, 'active', ?, 0, ?, ?, ?, ?)`,
    companyIns.lastId, 'POL-2026-0001', 'Nile Industries — Gold plan',
    daysAgo(60, 9).slice(0, 10), daysAgo(-305, 9).slice(0, 10), 12, 1, 5000000,
    'Demo contract. The real contract comes from the client.', uid.admin, daysAgo(60, 9), daysAgo(60, 9));
    const policyId = policyIns.lastId;
    const coveredCategories = ['Outpatient clinics', 'Labs', 'Imaging', 'Surgery', 'Drugs', 'Physiotherapy', 'Dental'];
    for (const category of coveredCategories) {
      q.run(db, `INSERT INTO policy_coverages (policy_id, scope, category, coverage, note)
                 VALUES (?, 'category', ?, 'covered', NULL)`, policyId, category);
    }
    q.run(db, `INSERT INTO policy_coverages (policy_id, scope, category, coverage, note)
               VALUES (?, 'category', 'Immunology', 'excluded', 'Immunology therapy is excluded from this plan.')`, policyId);
    // The member belongs to this policy; the demo account is male so the women-only rule is visible.
    // ===== البرنامج العلاجي: الوثيقة فيها برنامج، وحدوده هي حدود المشترك =====
    const programIns = q.run(db, `INSERT INTO policy_programs (policy_id, name, name_ar, annual_max_piasters, note, active, created_at, updated_at)
                                  VALUES (?,?,?,?,?,1,?,?)`,
    policyId, 'Gold', 'البرنامج الذهبي', 25000000, 'الحد الأقصى 250,000 والحدود الفرعية جواه', daysAgo(60, 9), daysAgo(60, 9));
    const programId = programIns.lastId;
    const programLimits = [
      ['dental', 350000, 0],
      ['optical', 200000, 0],
      ['pregnancy_delivery', 2000000, 0],
      ['drugs', 0, 1000],
      ['radiology', 0, 2000],
      ['labs', 0, 2000],
      ['operations', 0, 0],
      ['hospitalization', 0, 0],
      ['chronic_drugs', 0, 0],
      ['consultation', 0, 2000],
      ['physiotherapy', 0, 2500],
    ];
    for (const [category, subLimit, copayBps] of programLimits) {
      q.run(db, `INSERT INTO program_limits (program_id, category, sub_limit_piasters, copay_bps, created_at, updated_at)
                 VALUES (?,?,?,?,?,?)`, programId, category, subLimit, copayBps, daysAgo(60, 9), daysAgo(60, 9));
    }
    q.run(db, "UPDATE users SET policy_id = ?, program_id = ?, gender = 'male' WHERE id = ?", policyId, programId, uid.member);
    q.run(db, "UPDATE users SET policy_id = ? WHERE id = ?", policyId, uid['policy@demo.local']);

    // ===== قوائم أسعار المقدمين: كل مقدم على الفئات اللي بيقدمها بس =====
    // (المستشفى: عيادات/تحاليل/أشعة/عمليات/أدوية/علاج طبيعي — المعمل: تحاليل — الأشعة: أشعة — الصيدلية: أدوية)
    const priceByType = {
      hospital: ['Outpatient clinics', 'Labs', 'Imaging', 'Surgery', 'Drugs', 'Physiotherapy'],
      clinic: ['Outpatient clinics', 'Labs', 'Imaging', 'Physiotherapy'],
      doctor: ['Outpatient clinics'],
      lab: ['Labs'],
      scan: ['Imaging'],
      pharmacy: ['Drugs'],
    };

    // ===== Services =====
    // [code, name, category, contract_price, share%, cap, admin%]
    const services = [
      // [code, name, category, price, shareBps, cap, adminBps, description, unit, requiresPreapproval, annualLimit]
      ['CONSULT-01', 'Specialist consultation', 'Outpatient clinics', 40000, 2000, 10000, 500, 'Consultation with a specialist at the outpatient clinic', 'Visit', 1, 12],
      ['LAB-CBC', 'Complete Blood Count (CBC)', 'Labs', 15000, 1000, 5000, 500, 'Complete blood count performed at the lab', 'Test', 0, 24],
      ['RAD-MRI', 'Brain MRI', 'Imaging', 350000, 2000, 50000, 500, 'Brain MRI with contrast', 'Scan', 1, 2],
      ['SURG-APP', 'Appendectomy', 'Surgery', 1800000, 1000, 150000, 300, 'Laparoscopic appendectomy', 'Procedure', 1, 1],
      ['DRUG-30', 'Monthly chronic prescription', 'Drugs', 90000, 1500, 15000, 200, 'One month of chronic disease medication', 'Prescription', 0, 12],
      ['PHYSIO-06', 'Physiotherapy — 6 sessions', 'Physiotherapy', 120000, 2500, 20000, 500, 'Six-session physiotherapy programme', 'Programme', 1, 2],
      ['OBGYN-US', 'OB/GYN ultrasound', 'Outpatient clinics', 60000, 2000, 12000, 500, 'Pelvic ultrasound at the OB/GYN clinic', 'Scan', 0, 6],
      ['IMMUNO-01', 'Immunology therapy session', 'Immunology', 250000, 1500, 40000, 500, 'Specialist immunology therapy session', 'Session', 1, 6],
      // أسنان: كل إجراء بيتسجل على سن بترقيم FDI
      ['DENT-FILL', 'Dental filling', 'Dental', 90000, 2000, 20000, 500, 'Composite filling for one tooth', 'Tooth', 0, 4],
      ['DENT-EXT', 'Tooth extraction', 'Dental', 120000, 2000, 25000, 500, 'Simple extraction of one tooth', 'Tooth', 0, 2],
      ['DENT-RCT', 'Root canal treatment', 'Dental', 250000, 2000, 40000, 500, 'Root canal treatment for one tooth', 'Tooth', 1, 1],
      ['DENT-CROWN', 'Dental crown', 'Dental', 300000, 2000, 50000, 500, 'Crown for one tooth', 'Tooth', 1, 1],
    ];
    const sid = {};
    const serviceByCode = {};
    for (const [code, name, category, price, shareBps, cap, adminBps, description, unit, requiresPreapproval, annualLimit] of services) {
      const r = q.run(db, `INSERT INTO services
        (code, name, category, description, unit, requires_preapproval, annual_limit_count,
         contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      code, name, category, description, unit, requiresPreapproval, annualLimit, price, 0, cap, adminBps);
      if (AR_SERVICE_NAMES[code]) q.run(db, 'UPDATE services SET name_ar = ? WHERE id = ?', AR_SERVICE_NAMES[code], r.lastId);
      sid[code] = r.lastId;
      serviceByCode[code] = { id: r.lastId, contract_price_piasters: price, patient_share_bps: 0, patient_share_cap_piasters: cap, admin_fee_bps: adminBps, name, category };
    }
    // Dental services: every procedure is tied to a tooth (FDI)
    q.run(db, "UPDATE services SET requires_tooth = 1 WHERE code IN ('DENT-FILL','DENT-EXT','DENT-RCT','DENT-CROWN')");
    // Women-only services (the demo has one so the rule is visible end to end)
    q.run(db, "UPDATE services SET gender_restriction = 'female' WHERE code = 'OBGYN-US'");

    // ===== Provider price lists =====
    // [providerKey, serviceCode, price]
    const priceSeed = [
      ['hospital', 'CONSULT-01', 42000],
      ['hospital', 'LAB-CBC', 16000],
      ['hospital', 'RAD-MRI', 360000],
      ['hospital', 'SURG-APP', 1850000],
      ['hospital', 'DRUG-30', 95000],
      ['hospital', 'PHYSIO-06', 125000],
      ['hospital', 'OBGYN-US', 62000],
      ['hospital', 'IMMUNO-01', 260000],
      ['hospital', 'DENT-FILL', 96000],
      ['hospital', 'DENT-EXT', 130000],
      ['hospital', 'DENT-RCT', 270000],
      ['hospital', 'DENT-CROWN', 320000],
      ['clinic', 'CONSULT-01', 40000],
      ['clinic', 'DRUG-30', 92000],
      ['clinic', 'PHYSIO-06', 130000],
      ['clinic', 'LAB-CBC', 15500],
      ['clinic', 'OBGYN-US', 58000],
      ['clinic', 'IMMUNO-01', 250000],
      // Dental prices at the clinic and the orthopaedic doctor (dental procedures are performed there)
      ['clinic', 'DENT-FILL', 92000],
      ['clinic', 'DENT-EXT', 125000],
      ['clinic', 'DENT-RCT', 260000],
      ['clinic', 'DENT-CROWN', 310000],
      ['drOrtho', 'DENT-FILL', 95000],
      ['drOrtho', 'DENT-EXT', 128000],
      ['drOrtho', 'DENT-RCT', 265000],
      ['drOrtho', 'DENT-CROWN', 315000],
      ['lab', 'LAB-CBC', 14000],
      ['scan', 'RAD-MRI', 340000],
    ];
    const priceOf = (providerKey, code) => {
      const hit = priceSeed.find((p) => p[0] === providerKey && p[1] === code);
      return hit ? hit[2] : serviceByCode[code].contract_price_piasters;
    };
    // قائمة أسعار كل مقدم: كل خدمة في الفئات اللي بيقدمها، بسعر التعاقد، مع الأسعار المخصوصة اللي فوق
    const allProviders = q.all(db, 'SELECT id, type, specialty FROM providers');
    for (const provider of allProviders) {
      const categories = allowedCategories(provider);
      for (const service of q.all(db, 'SELECT id, code, category, contract_price_piasters FROM services WHERE active = 1')) {
        if (!categories.includes(String(service.category))) continue;
        const custom = priceSeed.find((row) => Number(pid[row[0]]) === Number(provider.id) && row[1] === service.code);
        const price = custom ? custom[2] : Number(service.contract_price_piasters);
        const exists = q.get(db, 'SELECT id FROM price_list_items WHERE provider_id = ? AND service_id = ?', provider.id, service.id);
        if (exists) {
          q.run(db, 'UPDATE price_list_items SET price_piasters = ?, active = 1, updated_at = ? WHERE id = ?', price, daysAgo(20, 10), exists.id);
        } else {
          q.run(db, `INSERT INTO price_list_items (provider_id, service_id, price_piasters, updated_by, updated_at)
                     VALUES (?,?,?,?,?)`, provider.id, service.id, price, uid.admin, daysAgo(20, 10));
        }
      }
    }

    // ===== Approval requests =====
    const requests = [
      // [service, providerKey, recommendation, amount, status, decided, reason, createdDay, decidedDay]
      ['RAD-MRI', 'hospital', 'Chronic headache with dizziness for three weeks; the doctor requested a brain MRI to rule out a vascular cause.', 380000, 'pending', false, null, 2, null],
      ['CONSULT-01', 'clinic', 'Recurrent right knee pain after exertion; needs an orthopaedic consultation.', 45000, 'pending', false, null, 1, null],
      ['SURG-APP', 'hospital', 'Acute right lower abdominal pain with fever; initial diagnosis is acute appendicitis.', 2000000, 'documents_requested', true, 'The treating doctor\'s report, the CT report and the blood count are required before the decision.', 6, 5],
      ['PHYSIO-06', 'clinic', 'Physiotherapy sessions after a sports shoulder injury.', 130000, 'rejected', true, 'The service is not covered by the benefit schedule for this category; a new request can be submitted after the medical report is updated.', 9, 8],
      ['LAB-CBC', 'lab', 'Routine blood count follow-up for chronic anaemia.', 15000, 'approved', true, 'Approved — the case meets the schedule conditions.', 4, 3],
      ['DRUG-30', 'clinic', 'Monthly blood pressure medication, three chronic items.', 95000, 'approved', true, 'Approved — chronic medication covered by the schedule.', 12, 11],
      ['CONSULT-01', 'clinic', 'General internal medicine consultation with lab result follow-up.', 40000, 'approved', true, 'Approved.', 16, 15],
      ['RAD-MRI', 'hospital', 'Lumbar spine MRI for lower back pain radiating down the leg.', 360000, 'approved', true, 'Approved — after reviewing the doctor\'s report.', 22, 21],
      ['SURG-APP', 'hospital', 'Appendectomy — emergency case already performed.', 1750000, 'approved', true, 'Exceptional approval — emergency case.', 26, 25],
      ['CONSULT-01', 'drOrtho', 'Right shoulder joint pain for a month; needs a specialist orthopaedic consultation.', 45000, 'pending', false, null, 1, null],
      ['CONSULT-01', 'drInternal', 'Blood pressure and diabetes follow-up with an internal medicine consultation and routine labs.', 43000, 'approved', true, 'Approved — routine follow-up.', 5, 4],
      // Assistant demo encounter: labs, imaging and a prescription, with results written so they appear in the assistant reply
      ['LAB-CBC', 'hospital', 'Complete blood count to follow up anaemia and chronic headache.', 18000, 'approved', true, 'Approved — the case meets the schedule conditions.', 2, 2,
        'Haemoglobin 10.8 g/dL (mild anaemia) — white cells 7.2k — platelets 260k — MCV 76 (low).'],
      ['RAD-MRI', 'hospital', 'Brain MRI without contrast for chronic headache.', 390000, 'approved', true, 'Approved — after reviewing the doctor\'s report.', 2, 2,
        'No acute findings: no haemorrhage, mass or infarct. Sinuses clear. Recommendation: medical follow-up.'],
      ['DRUG-30', 'hospital', 'Monthly anaemia medication (iron plus folic acid).', 98000, 'approved', true, 'Approved — chronic medication covered by the schedule.', 2, 2,
        'Iron 100 mg — one tablet daily after food for 30 days, plus folic acid 5 mg one tablet daily.'],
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
        patientShareBps: copayBpsForService(db, uid.member, { category: s.category }),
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

    // ===== Request raised by the provider itself (Dr. Ahmed Samir) =====
    {
      const code = 'PHYSIO-06';
      const s2 = serviceByCode[code];
      const unitPrice = priceOf('drOrtho', code);
      const amount = 125000;
      const est = computeClaim({
        invoicePiasters: amount,
        contractPricePiasters: unitPrice,
        patientShareBps: copayBpsForService(db, uid.member, { category: s2.category }),
        patientShareCapPiasters: s2.patient_share_cap_piasters,
        adminFeeBps: s2.admin_fee_bps,
      });
      const no = `REQ-${year}-${String(reqSeq + 1).padStart(4, '0')}`;
      q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
         unit_price_piasters, patient_share_estimate_piasters, status, created_by, source, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
      no, uid.member, sid[code], pid.drOrtho,
      'Shoulder injury rehabilitation — the doctor requested six physiotherapy sessions.\nProvider note: sessions start next week.',
      amount, unitPrice, est.patientShare, uid['doctor.ortho@demo.local'], 'provider', daysAgo(1, 10), daysAgo(1, 10));
    }

    // ===== Pre-approvals =====
    const dayStr = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const chronicReq = requestIds.find((r) => r.code === 'DRUG-30');
    {
      // 1) Standard pre-approval: physiotherapy plus a follow-up consultation at the clinic
      const ins = q.run(db, `INSERT INTO pre_authorizations
        (auth_no, member_id, provider_id, kind, status, valid_from, valid_to, quantity_limit, quantity_used,
         monthly_count, amount_cap_piasters, amount_used_piasters, reason, notes, created_by, created_at, updated_at)
        VALUES (?,?,?,?,'active',?,?,?,0,NULL,?,0,?,?,?,?,?)`,
      'TMP-1', uid.member, pid.hospital, 'standard', dayStr(10), dayStr(-80), 6, 700000,
      'Right shoulder injury rehabilitation — six physiotherapy sessions with a follow-up consultation.',
      'Sessions twice a week, and the consultation after the fourth session.',
      uid.approvals, daysAgo(10, 11), daysAgo(10, 11));
      q.run(db, 'UPDATE pre_authorizations SET auth_no = ? WHERE id = ?', `PA-${year}-0001`, ins.lastId);
      for (const code of ['PHYSIO-06', 'CONSULT-01']) {
        q.run(db, 'INSERT INTO pre_authorization_services (auth_id, service_id) VALUES (?,?)', ins.lastId, sid[code]);
      }
    }
    {
      // 2) Chronic recurring pre-approval: monthly blood pressure medication for six months
      const ins = q.run(db, `INSERT INTO pre_authorizations
        (auth_no, member_id, provider_id, kind, status, valid_from, valid_to, quantity_limit, quantity_used,
         monthly_count, amount_cap_piasters, amount_used_piasters, reason, notes, created_by, created_at, updated_at)
        VALUES (?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?)`,
      'TMP-2', uid.member, pid.clinic, 'chronic', dayStr(30), dayStr(-150), 6, 1, 1, 570000, 95000,
      'Chronic hypertension treatment — regular monthly dispensing for six months.',
      'Dose is fixed; doctor review after the third dispense.',
      uid.approvals, daysAgo(30, 10), daysAgo(2, 10));
      q.run(db, 'UPDATE pre_authorizations SET auth_no = ? WHERE id = ?', `PA-${year}-0002`, ins.lastId);
      q.run(db, 'INSERT INTO pre_authorization_services (auth_id, service_id) VALUES (?,?)', ins.lastId, sid['DRUG-30']);
      // Link the first month\'s dispense to the existing approved request
      if (chronicReq) {
        q.run(db, 'UPDATE approval_requests SET pre_auth_id = ? WHERE id = ?', ins.lastId, chronicReq.id);
      }
    }

    // ===== Service codes and encounters =====
    requestIds.forEach((r, i) => {
      q.run(db, 'UPDATE approval_requests SET service_code = ? WHERE id = ?',
        `SVC-${year}-${String(i + 1).padStart(4, '0')}`, r.id);
    });

    // Hospital encounter (brain MRI) and clinic encounter (chronic medication plus consultation)
    const visitSeed = [
      {
        no: 1, providerKey: 'hospital', day: 2, indexes: [0],
        complaint: 'Chronic headache with dizziness for three weeks.',
        diagnosis: 'Chronic headache — need to rule out a vascular problem.',
        plan: 'Brain MRI with contrast, then follow-up after the result.',
        notes: 'Does the member have a contrast allergy? No.',
      },
      {
        no: 3, providerKey: 'hospital', day: 2, indexes: [11, 12, 13],
        complaint: 'Persistent headache and dizziness with general fatigue for two weeks.',
        diagnosis: 'Mild anaemia with tension headache — needs a blood count and brain MRI.',
        plan: 'Complete blood count, brain MRI and one month of anaemia medication, with follow-up after the result.',
        notes: 'Assistant demo encounter: labs, imaging and a prescription on the same encounter.',
      },
      {
        no: 2, providerKey: 'clinic', day: 12, indexes: [5, 6],
        complaint: 'Blood pressure follow-up and mild headache.',
        diagnosis: 'Chronic hypertension — stable on current treatment.',
        plan: 'Monthly blood pressure medication plus an internal medicine follow-up consultation.',
        notes: 'Next follow-up in a month with a blood count.',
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

    // Any request still without a service code (such as the provider-submitted one) gets a code
    const noCode = q.all(db, 'SELECT id FROM approval_requests WHERE service_code IS NULL ORDER BY id');
    noCode.forEach((row, i) => {
      q.run(db, 'UPDATE approval_requests SET service_code = ? WHERE id = ?',
        `SVC-${year}-${String(requestIds.length + i + 1).padStart(4, '0')}`, row.id);
    });

    // ===== Drug catalog =====
    // [code, trade, ingredient, form, strength, publicPrice, contractPrice, shareBps, cap]
    // [code, trade, ingredient, form, strength, unitLabel, packSize, packType, dropsPerMl, publicPrice, contractPrice, shareBps, cap]
    const drugSeed = [
      ['DRG-0001', 'Concor 5 mg', 'Bisoprolol fumarate', 'Tablets', '5 mg', 'Tablet', 30, 'Box', null, 4500, 3600, 1500, 2000],
      ['DRG-0002', 'Glucophage 500 mg', 'Metformin hydrochloride', 'Tablets', '500 mg', 'Tablet', 30, 'Box', null, 3200, 2500, 1500, 1500],
      ['DRG-0003', 'Amoxil 500 mg', 'Amoxicillin', 'Capsules', '500 mg', 'Capsule', 12, 'Strip', null, 6000, 4800, 2000, 2000],
      ['DRG-0004', 'Brufen 400 mg', 'Ibuprofen', 'Tablets', '400 mg', 'Tablet', 20, 'Strip', null, 2800, 2200, 2500, 1000],
      ['DRG-0005', 'Ventolin inhaler', 'Salbutamol', 'Inhaler', '100 mcg', 'Dose', 200, 'Box', null, 8500, 6800, 1500, 2000],
      ['DRG-0006', 'Losec 20 mg', 'Omeprazole', 'Capsules', '20 mg', 'Capsule', 14, 'Box', null, 5200, 4100, 2000, 1500],
      ['DRG-0007', 'Zyrtec 10 mg', 'Cetirizine hydrochloride', 'Tablets', '10 mg', 'Tablet', 10, 'Strip', null, 3000, 2400, 2500, 1000],
      ['DRG-0008', 'Augmentin 1 g', 'Amoxicillin + clavulanic acid', 'Tablets', '1 g', 'Tablet', 14, 'Box', null, 11500, 9200, 2000, 2500],
      ['DRG-0009', 'Tobtic eye drops', 'Tobramycin', 'Eye drops', '0.3%', 'Drop', 5, 'Bottle', 20, 4200, 3400, 2000, 1200],
      ['DRG-0010', 'Augmentin syrup', 'Amoxicillin + clavulanic acid', 'Syrup', '457 mg/5 ml', 'ml', 100, 'Bottle', null, 9500, 7600, 2000, 2000],
    ];
    const did = {};
    for (const [code, trade, ingredient, form, strength, unitLabel, packSize, packType, dropsPerMl,
      publicPrice, contractPrice, shareBps, cap] of drugSeed) {
      const r = q.run(db, `INSERT INTO drugs
        (code, trade_name, active_ingredient, form, strength, unit_label, pack_size, pack_type, drops_per_ml,
         public_price_piasters, contract_price_piasters, patient_share_bps, patient_share_cap_piasters, chronic)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      code, trade, ingredient, form, strength, unitLabel, packSize, packType, dropsPerMl,
      publicPrice, contractPrice, 0, cap,
      ['DRG-0001', 'DRG-0002', 'DRG-0005'].includes(code) ? 1 : 0);
      did[code] = r.lastId;
    }

    // ===== Claims created from approved requests =====
    const approved = requestIds.filter((x) => x.status === 'approved');
    const claimsSeed = [
      // [requestIndex, invoiceNo, invoiceAmount, paidAmount, status, reason, day]
      [0, null, null, 0, 'received', null, 3],
      [1, 'INV-' + year + '-0731', 97000, 0, 'calculated', null, 11],
      [2, 'INV-' + year + '-0698', 42000, 6000, 'partially_paid', null, 15],
      [3, 'INV-' + year + '-0512', 355000, 0, 'paid', null, 21],
      [4, 'INV-' + year + '-0433', 1750000, 0, 'rejected', 'The invoice is not signed and stamped by the hospital, and its amount is above the approved contract price for the emergency case.', 25],
      [5, 'INV-' + year + '-0488', 43000, 0, 'calculated', null, 4],
      // Assistant demo encounter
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
          patientShareBps: copayBpsForService(db, uid.member, { category: s.category }),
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
         created_by, calculated_by, calculated_at, rejected_at, rejected_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      claimNo, reqRow.id, uid.member, pid[reqRow.providerKey], sid[reqRow.code], status, invoiceNo,
      invoiceAmount, reqRow.unitPrice, calc.billable, calc.discount, calc.adminFee, calc.patientShare, net, paidAmount,
      reason, uid.claims, invoiceAmount ? uid.claims : null, invoiceAmount ? daysAgo(day, 13) : null,
      status === 'rejected' ? daysAgo(day, 14) : null, status === 'rejected' ? uid.claims : null,
      daysAgo(day, 11), daysAgo(day, 13));

      if (paidAmount > 0) {
        q.run(db, `INSERT INTO payments (claim_id, amount_piasters, method, reference, note, created_by, created_at)
                   VALUES (?,?,?,?,?,?,?)`,
        r.lastId, paidAmount, 'bank_transfer', 'TRF-' + String(8000 + r.lastId), status === 'paid' ? 'Full payment' : 'Partial payment', uid.claims, daysAgo(Math.max(0, day - 2), 14));
      }
      claimIds.push({ id: r.lastId, providerKey: reqRow.providerKey });
    }

    // ===== Claim submission batch from the provider (clinic) =====
    const clinicClaims = claimIds.filter((c) => c.providerKey === 'clinic').slice(0, 2);
    if (clinicClaims.length) {
      const batchNo = `BT-${year}-0001`;
      const b = q.run(db, `INSERT INTO claim_batches (batch_no, provider_id, note, created_by, created_at)
                           VALUES (?,?,?,?,?)`,
      batchNo, pid.clinic, 'First week of the month claims', uid['doctor.internal@demo.local'], daysAgo(3, 12));
      clinicClaims.forEach((c, i) => {
        q.run(db, 'UPDATE claims SET batch_id = ?, batch_position = ?, invoice_no = ? WHERE id = ?',
          b.lastId, i + 1, `${batchNo}-${String(i + 1).padStart(2, '0')}`, c.id);
      });
    }

    // ===== Demo dispense =====
    {
      const chronicAuth = q.get(db, "SELECT * FROM pre_authorizations WHERE kind = 'chronic' ORDER BY id LIMIT 1");
      const drugs = q.all(db, "SELECT * FROM drugs WHERE code IN ('DRG-0001','DRG-0002') ORDER BY code");
      if (drugs.length) {
        dispenseDrugs(db, {
          member: { id: uid.member, full_name: 'Mona Ibrahim', employee_no: 'EMP-1001', email: 'member@demo.local' },
          pharmacyId: pid.pharmacy,
          pharmacistId: uid['pharmacy@demo.local'],
          lines: drugs.map((drug) => ({ drug, dosePerIntake: 1, timesPerDay: 1, days: 30 })),
          preAuthId: chronicAuth ? chronicAuth.id : null,
          note: 'Monthly blood pressure and diabetes medication',
        });
      }
    }

    // ===== Documents =====
    const reqRows = q.all(db, 'SELECT id, request_no, status FROM approval_requests ORDER BY id');
    const claimRows = q.all(db, 'SELECT id, claim_no, provider_id FROM claims ORDER BY id');
    const docSeed = [
      ['request', reqRows[0].id, 'imaging', 'Brain CT report', 'received', 'DOC-' + year + '-1001', 'Uploaded by the member', 2, 1],
      ['request', reqRows[0].id, 'medical_report', 'Treating doctor\'s report', 'requested', null, 'Required before the decision', 1, null],
      ['request', reqRows[2].id, 'medical_report', 'Treating doctor\'s report', 'received', 'DOC-' + year + '-1002', null, 6, 5],
      ['request', reqRows[2].id, 'lab_result', 'Blood count results', 'accepted', 'DOC-' + year + '-1003', 'Matches the requirement', 6, 4],
      ['claim', claimRows[1].id, 'invoice', 'Hospital invoice', 'received', 'INV-' + year + '-0731', 'Awaiting financial review', 11, 11],
      ['claim', claimRows[2].id, 'invoice', 'Clinic invoice', 'accepted', 'INV-' + year + '-0698', null, 15, 14],
      ['claim', claimRows[3].id, 'invoice', 'MRI invoice', 'accepted', 'INV-' + year + '-0512', null, 21, 20],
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

    // ===== Appointments and the account assistant =====
    const nextWeek = new Date();
    nextWeek.setUTCDate(nextWeek.getUTCDate() + 5);
    const apptDate = nextWeek.toISOString().slice(0, 10) + ' 11:00';
    q.run(db, `INSERT INTO appointments (member_id, provider_id, service_id, scheduled_at, status, note, created_by, created_at)
               VALUES (?,?,?,?, 'booked', ?, ?, ?)`,
    uid.member, pid.drOrtho, sid['CONSULT-01'], apptDate, 'Imaging result follow-up', uid.member, daysAgo(1, 12));

    // Conversation between the member assistant and the hospital assistant (the same conversation from both sides)
    const peerMember = q.run(db, `INSERT INTO assistant_threads (owner_user_id, peer_user_id, kind, title, created_at, updated_at)
                                  VALUES (?,?, 'peer', ?, ?, ?)`,
    uid.member, uid['hospital@demo.local'], 'Conversation with the Nile Hospital administration assistant', daysAgo(2, 10), daysAgo(2, 10));
    const peerHospital = q.run(db, `INSERT INTO assistant_threads (owner_user_id, peer_user_id, kind, title, created_at, updated_at)
                                    VALUES (?,?, 'peer', ?, ?, ?)`,
    uid['hospital@demo.local'], uid.member, 'Conversation with Mona Ibrahim\'s assistant', daysAgo(2, 10), daysAgo(2, 10));

    const peerBody = 'Send the MRI results to the doctor for request REQ-' + year + '-0001. Regarding request REQ-' + year + '-0001 (Brain MRI) — attached results: Brain CT report.';
    const peerReply = 'Received Mona Ibrahim\'s message. It will be reviewed with the request file, and any update will reach you here and on your account.';
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerMember.lastId, 'user', 'Send the MRI results to the doctor for request REQ-' + year + '-0001', null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerMember.lastId, 'peer', peerBody, null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerMember.lastId, 'assistant', peerReply, null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerHospital.lastId, 'peer', peerBody, null, daysAgo(2, 10));
    q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      peerHospital.lastId, 'assistant', peerReply, null, daysAgo(2, 10));

    // ===== Batch payment for Nile Hospital =====
    const hospitalPayments = q.all(db, `SELECT pm.id, pm.amount_piasters FROM payments pm
                                        JOIN claims c ON c.id = pm.claim_id WHERE c.provider_id = ?`, pid.hospital);
    if (hospitalPayments.length) {
      const total = hospitalPayments.reduce((sum, p) => sum + Number(p.amount_piasters), 0);
      const batch = q.run(db, `INSERT INTO payment_batches
        (batch_no, provider_id, method, reference, note, total_piasters, claims_count, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
      'TMP-BATCH', pid.hospital, 'bank_transfer', 'TRF-BATCH-' + year, 'Provider dues payment', total,
      hospitalPayments.length, uid.claims, daysAgo(2, 14));
      q.run(db, 'UPDATE payment_batches SET batch_no = ? WHERE id = ?',
        `PAY-${year}-${String(batch.lastId).padStart(4, '0')}`, batch.lastId);
      for (const p of hospitalPayments) {
        q.run(db, 'UPDATE payments SET batch_id = ? WHERE id = ?', batch.lastId, p.id);
      }
    }

    // ===== Demo notifications =====
    const notifications = [
      [uid.approvals, 'New approval request', 'Mona Ibrahim submitted request REQ-' + year + '-0001 — Brain MRI.', '/approvals'],
      [uid.claims, 'New claim from an approval', 'Claim CLM-' + year + '-0001 arrived from request REQ-' + year + '-0005.', '/claims'],
      [uid.member, 'Your claim was calculated', 'Your share payable to the provider on the monthly prescription claim.', '/member/claims'],
      [uid.admin, 'Welcome', 'This is demo data for the pilot. Review the users screen before any real use.', '/admin/users'],
      [uid['hospital@demo.local'], 'New approval request for your hospital', 'A new brain MRI request is waiting — review it from the provider portal.', '/portal/requests'],
      [uid['doctor.ortho@demo.local'], 'New approval request', 'A new orthopaedic consultation request is awaiting an Approvals decision.', '/portal/requests'],
    ];
    for (const [userId, title, body, link] of notifications) {
      q.run(db, 'INSERT INTO notifications (user_id, title, body, link, created_at) VALUES (?,?,?,?,?)',
        userId, title, body, link, daysAgo(1, 9));
    }

    // ===== توسيع البيانات: شركات ووثائق وبرامج ومشتركين وحالات كفاية =====
    seedDemoVolume(db, { uid, pid, sid, priceOf, daysAgo, year, hash, policyId, programId });

    q.run(db, 'INSERT INTO audit_events (actor_id, action, entity, details, created_at) VALUES (?,?,?,?,?)',
      uid.admin, 'seed.loaded', 'system', JSON.stringify({ note: 'Demo data for the pilot' }), daysAgo(30, 8));
  });

  // ICD-10 code list: loaded once into an empty table (it is reference data, not demo data)
  const icd = loadIcd10(db);

  return { seeded: true, icd10: icd.loaded };
}

export function wipe(db) {
  wipeTables(db);
}

// Direct run: node src/db/seed.js [--reset]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  migrate(db);
  if (process.argv.includes('--reset')) {
    wipe(db);
    console.log('Old data deleted.');
  }
  const res = await seed(db, { password: config.seedPassword, providerPassword: config.seedProviderPassword });
  console.log(res.seeded ? 'Demo data loaded.' : 'The database already has data — use --reset to reload.');
  db.close();
}
