import { q } from '../db/index.js';
import { nowIso } from './dates.js';
import { nextCode } from './codes.js';
import { findApplicable, authState, consumeAuth, createClaimForRequest } from './preauth.js';
import { lineShare, computePack } from './drugs.js';
import { notify, notifyRole, audit } from './notify.js';

export const nextDispenseNo = (db) => nextCode(db, { table: 'dispenses', column: 'dispense_no', prefix: 'DSP' });

// البحث عن المشترك بكود المشترك (الرقم الوظيفي) أو رقمه أو إيميله
export function findMember(db, raw) {
  const code = String(raw || '').trim();
  if (!code) return null;
  return q.get(db, `SELECT * FROM users WHERE role = 'member' AND active = 1
                    AND (employee_no = ? OR email = ? OR id = ?)
                    LIMIT 1`, code, code, Number(code) || -1);
}

// الموافقات المسبقة السارية للمشترك (المزمنة أولًا) — عشان الصيدلي يشوف الكمية المتبقية
export function activeAuths(db, memberId) {
  const rows = q.all(db, `SELECT pa.*, p.name AS provider_name,
                                 GROUP_CONCAT(s.name, '، ' ORDER BY s.name) AS service_names
                          FROM pre_authorizations pa
                          LEFT JOIN providers p ON p.id = pa.provider_id
                          LEFT JOIN pre_authorization_services ps ON ps.auth_id = pa.id
                          LEFT JOIN services s ON s.id = ps.service_id
                          WHERE pa.member_id = ? AND pa.status = 'active'
                          GROUP BY pa.id, p.name
                          ORDER BY CASE pa.kind WHEN 'chronic' THEN 0 ELSE 1 END, pa.valid_to ASC`, memberId);
  return rows.map((a) => ({ ...a, state: authState(a) })).filter((a) => a.state === 'active');
}

// آخر صرف لنفس الدواء لنفس المشترك (تنبيه الصرف الحديث)
export const recentDrugDispense = (db, memberId, drugId, days = 7) => q.get(db, `
  SELECT d.id, d.dispense_no, d.created_at, di.quantity
  FROM dispense_items di
  JOIN dispenses d ON d.id = di.dispense_id
  WHERE d.member_id = ? AND di.drug_id = ?
    AND d.created_at >= datetime('now', ?)
  ORDER BY d.created_at DESC LIMIT 1`, memberId, drugId, `-${Number(days)} days`);

// منع الصرف المكرر لنفس الموافقة/الروشتة في نفس الفترة
export const recentAuthDispense = (db, preAuthId, days = 20) => {
  if (!preAuthId) return null;
  return q.get(db, `SELECT * FROM dispenses WHERE pre_auth_id = ?
                    AND created_at >= datetime('now', ?)
                    ORDER BY created_at DESC LIMIT 1`, preAuthId, `-${Number(days)} days`);
};

// ===== الصرف =====
// lines: [{ drug, quantity }]
export function dispenseDrugs(db, {
  member, pharmacyId, pharmacistId, lines, preAuthId = null, note = null,
}) {
  if (!lines.length) {
    const err = new Error('اختار دواء واحد على الأقل.');
    err.status = 400; throw err;
  }
  const pharmacy = q.get(db, 'SELECT * FROM providers WHERE id = ?', pharmacyId);
  if (!pharmacy) { const e = new Error('الصيدلية غير موجودة.'); e.status = 404; throw e; }

  const items = lines.map(({ drug, dosePerIntake, timesPerDay, days }) => {
    const pack = computePack(drug, { dosePerIntake, timesPerDay, days });
    const { share, unitNet } = lineShare(drug, pack.packs);
    const contract = Number(drug.contract_price_piasters) * pack.packs;
    const publicPrice = Number(drug.public_price_piasters) * pack.packs;
    return {
      drug, pack,
      quantity: pack.packs,
      publicPrice, contract, share,
      // نفس معادلة المطالبات: صافي السطر = محتسب − مصاريف إدارية − تحمّل المريض (مصاريف الأدوية صفر)
      net: unitNet * pack.packs,
    };
  });

  const totalPublic = items.reduce((s, i) => s + i.publicPrice, 0);
  const totalContract = items.reduce((s, i) => s + i.contract, 0);
  const totalShare = items.reduce((s, i) => s + i.share, 0);
  const netPayable = items.reduce((s, i) => s + i.net, 0);

  // الموافقة المسبقة (لو موجودة): لازم تكون سارية، وميكنش اتصرف عليها في الفترة الأخيرة
  let auth = null;
  const drugService = q.get(db, "SELECT * FROM services WHERE code = 'DRUG-30'");
  if (preAuthId) {
    auth = q.get(db, 'SELECT * FROM pre_authorizations WHERE id = ? AND member_id = ?', preAuthId, member.id);
    if (!auth) { const e = new Error('الموافقة المسبقة غير موجودة للمشترك ده.'); e.status = 404; throw e; }
    if (authState(auth) !== 'active') { const e = new Error('الموافقة المسبقة مش سارية.'); e.status = 409; throw e; }
    if (Number(auth.quantity_used) >= Number(auth.quantity_limit)) {
      const e = new Error('الموافقة المسبقة استُهلكت بالكامل.'); e.status = 409; throw e;
    }
    const neededDispenses = items.reduce((sum, i) => sum + Math.max(1, Math.ceil(i.pack.days / 30)), 0);
    const remaining = Number(auth.quantity_limit) - Number(auth.quantity_used);
    if (neededDispenses > remaining) {
      const e = new Error(`المدة المطلوبة (${neededDispenses} صرف) أكبر من المتبقي في الموافقة (${remaining} صرف). قلّل المدة أو اطلب موافقة إضافية.`);
      e.status = 409; throw e;
    }
    if (auth.amount_cap_piasters !== null
      && Number(auth.amount_used_piasters) + totalContract > Number(auth.amount_cap_piasters)) {
      const e = new Error('قيمة الصرف أكبر من السقف المالي المتبقي في الموافقة.'); e.status = 409; throw e;
    }
    const dup = recentAuthDispense(db, auth.id);
    if (dup) {
      const e = new Error(`الروشتة دي اتصرفت قبل كده في ${dup.dispense_no} بتاريخ ${String(dup.created_at).slice(0, 10)}.`);
      e.status = 409; throw e;
    }
  } else if (drugService) {
    auth = findApplicable(db, { memberId: member.id, serviceId: drugService.id, providerId: pharmacyId, amountPiasters: totalContract });
  }

  const now = nowIso();
  const service = drugService || q.get(db, 'SELECT * FROM services LIMIT 1');
  const dispenseNo = nextDispenseNo(db);
  const serviceCode = nextCode(db, { table: 'approval_requests', column: 'service_code', prefix: 'SVC' });

  const reqIns = q.run(db, `INSERT INTO approval_requests
    (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters,
     unit_price_piasters, patient_share_estimate_piasters, status, decided_at, decision_reason,
     created_by, source, service_code, pre_auth_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?, 'approved', ?, ?, ?, 'pharmacy', ?, ?, ?, ?)`,
  'TMP-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8),
  member.id, service.id, pharmacyId,
  `صرف أدوية من ${pharmacy.name}: ${items.map((i) => `${i.drug.trade_name} (${i.pack.dosePerIntake} ${i.pack.unitLabel} × ${i.pack.timesPerDay}/يوم لمدة ${i.pack.days} يوم = ${i.quantity} ${i.pack.packType})`).join('، ')}`,
  totalContract, totalContract, totalShare, now,
  auth ? `صرف بموجب الموافقة المسبقة ${auth.auth_no}.` : 'صرف أدوية مباشر من الصيدلية.',
  pharmacistId, serviceCode, auth ? auth.id : null, now, now);
  const requestNo = `REQ-${new Date().getFullYear()}-${String(reqIns.lastId).padStart(4, '0')}`;
  q.run(db, 'UPDATE approval_requests SET request_no = ? WHERE id = ?', requestNo, reqIns.lastId);

  const claim = createClaimForRequest(db, {
    requestId: reqIns.lastId, memberId: member.id, providerId: pharmacyId,
    serviceId: service.id, unitPrice: totalContract,
  });
  q.run(db, `UPDATE claims SET status = 'calculated', invoice_no = ?, invoice_amount_piasters = ?,
              billable_piasters = ?, discount_piasters = ?, admin_fee_piasters = 0,
              patient_share_piasters = ?, net_payable_piasters = ?, calculated_by = ?, calculated_at = ?, updated_at = ?
             WHERE id = ?`,
  dispenseNo, totalPublic, totalContract, Math.max(0, totalPublic - totalContract), totalShare, netPayable,
  pharmacistId, now, now, claim.id);

  const dispIns = q.run(db, `INSERT INTO dispenses
    (dispense_no, member_id, pharmacy_id, pharmacist_id, pre_auth_id, request_id, claim_id, note,
     total_public_piasters, total_contract_piasters, patient_share_piasters, net_payable_piasters, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  dispenseNo, member.id, pharmacyId, pharmacistId, auth ? auth.id : null, reqIns.lastId, claim.id, note,
  totalPublic, totalContract, totalShare, netPayable, now);

  for (const item of items) {
    q.run(db, `INSERT INTO dispense_items
      (dispense_id, drug_id, quantity, dose_per_intake, times_per_day, days, total_units,
       unit_public_piasters, unit_contract_piasters, patient_share_piasters, net_piasters)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    dispIns.lastId, item.drug.id, item.quantity, item.pack.dosePerIntake, item.pack.timesPerDay,
    item.pack.days, item.pack.totalUnits, item.drug.public_price_piasters,
    item.drug.contract_price_piasters, item.share, item.net);
  }

  const consumedEvents = items.reduce((sum, i) => sum + Math.max(1, Math.ceil(i.pack.days / 30)), 0);
  if (auth) consumeAuth(db, auth, totalContract, consumedEvents);

  audit(db, pharmacistId, 'dispense.created', 'dispense', dispIns.lastId, {
    dispense_no: dispenseNo, claim_no: claim.claimNo, request_no: requestNo,
    pre_auth: auth ? auth.auth_no : null, totalContract, totalShare,
  });
  notify(db, member.id, {
    title: `صرف أدوية ${dispenseNo}`,
    body: `${pharmacy.name}: ${items.map((i) => `${i.drug.trade_name} (${i.quantity} ${i.pack.packType})`).join('، ')} — تحمّلك ${(totalShare / 100).toFixed(2)} ج.م.`,
    link: `/member/dispenses`,
  });
  notifyRole(db, 'claims', {
    title: 'مطالبة صرف أدوية',
    body: `الصيدلية ${pharmacy.name} صرفت ${dispenseNo} للمشترك ${member.full_name} — صافي ${(netPayable / 100).toFixed(2)} ج.م.`,
    link: `/claims/${claim.id}`,
  });

  return {
    id: dispIns.lastId, dispenseNo, requestNo, serviceCode, claimId: claim.id, claimNo: claim.claimNo,
    totalPublic, totalContract, totalShare, netPayable, auth,
  };
}

export const dispenseItems = (db, dispenseId) => q.all(db, `
  SELECT di.*, d.code AS drug_code, d.trade_name, d.active_ingredient, d.form, d.strength,
         d.unit_label, d.pack_size, d.pack_type, d.drops_per_ml
  FROM dispense_items di JOIN drugs d ON d.id = di.drug_id
  WHERE di.dispense_id = ? ORDER BY di.id`, dispenseId);

export const loadDispense = (db, dispenseId) => q.get(db, `
  SELECT d.*, m.full_name AS member_name, m.employee_no, m.email AS member_email,
         p.name AS pharmacy_name, u.full_name AS pharmacist_name,
         pa.auth_no, pa.kind AS auth_kind,
         c.claim_no, c.status AS claim_status, c.paid_piasters, c.net_payable_piasters,
         ar.request_no, ar.service_code
  FROM dispenses d
  JOIN users m ON m.id = d.member_id
  JOIN providers p ON p.id = d.pharmacy_id
  LEFT JOIN users u ON u.id = d.pharmacist_id
  LEFT JOIN pre_authorizations pa ON pa.id = d.pre_auth_id
  LEFT JOIN claims c ON c.id = d.claim_id
  LEFT JOIN approval_requests ar ON ar.id = d.request_id
  WHERE d.id = ?`, dispenseId);
