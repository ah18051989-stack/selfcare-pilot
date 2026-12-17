import { q } from '../db/index.js';
import { nextCode } from './codes.js';
import { computeClaim } from './money.js';

export const DRUG_FORMS = ['أقراص', 'كبسولات', 'شراب', 'قطرة عين', 'مرهم', 'حقن', 'بخاخ'];
export const PACK_TYPES = ['علبة', 'شريط', 'زجاجة', 'أنبوبة'];
export const UNIT_LABELS = ['قرص', 'كبسولة', 'مل', 'قطرة', 'جرعة', 'جرام'];

export const nextDrugCode = (db) => nextCode(db, { table: 'drugs', column: 'code', prefix: 'DRG' });

// نوع الحساب: وحدات صلبة / سائل بالمل / قطرة
export const unitMode = (drug) => {
  const label = String(drug.unit_label || '');
  if (label === 'قطرة') return 'drops';
  if (label === 'مل') return 'liquid';
  return 'units';
};

// سعة العبوة بالوحدة الأساسية (قرص/مل/قطرة)
export const packCapacity = (drug) => {
  const packSize = Number(drug.pack_size || 0);
  if (unitMode(drug) === 'drops') {
    return packSize * Number(drug.drops_per_ml || 20);
  }
  return packSize;
};

// حساب الجرعة: جرعة × مرات × أيام = إجمالي الوحدات، وعدد العبوات الكاملة (تقريب لأعلى)
export function computePack(drug, { dosePerIntake = 1, timesPerDay = 1, days = 1 } = {}) {
  const dose = Math.max(0.01, Number(dosePerIntake) || 1);
  const times = Math.max(1, Math.min(24, Number(timesPerDay) || 1));
  const durationDays = Math.max(1, Math.min(365, Number(days) || 1));
  const totalUnits = Math.ceil(dose * times * durationDays);
  const capacity = Math.max(1, packCapacity(drug));
  const packs = Math.max(1, Math.ceil(totalUnits / capacity));
  return {
    mode: unitMode(drug),
    unitLabel: drug.unit_label || 'وحدة',
    packType: drug.pack_type || 'علبة',
    packSize: Number(drug.pack_size || 1),
    capacity,
    dosePerIntake: dose,
    timesPerDay: times,
    days: durationDays,
    totalUnits,
    packs,
    coveredUnits: packs * capacity,
    extraUnits: packs * capacity - totalUnits,
  };
}

// تحمّل المشترك على سطر دواء: نفس معادلة المطالبات (computeClaim) لكل عبوة، بحد أقصى للسطر
export function lineShare(drug, packs = 1) {
  const contract = Number(drug.contract_price_piasters);
  const publicPrice = Number(drug.public_price_piasters) || contract;
  const calc = computeClaim({
    invoicePiasters: publicPrice,
    contractPricePiasters: contract,
    patientShareBps: Number(drug.patient_share_bps || 0),
    patientShareCapPiasters: drug.patient_share_cap_piasters === null || drug.patient_share_cap_piasters === undefined
      ? null : Number(drug.patient_share_cap_piasters),
    adminFeeBps: 0,
  });
  return {
    unitShare: calc.patientShare,
    share: calc.patientShare * packs,
    unitNet: calc.netPayable,
    unitBillable: calc.billable,
    unitDiscount: calc.discount,
  };
}

export const searchDrugs = (db, term = '') => {
  const t = String(term || '').trim();
  if (!t) return q.all(db, 'SELECT * FROM drugs WHERE active = 1 ORDER BY trade_name LIMIT 100');
  const like = `%${t}%`;
  return q.all(db, `SELECT * FROM drugs WHERE active = 1
                    AND (code LIKE ? OR trade_name LIKE ? OR active_ingredient LIKE ?)
                    ORDER BY trade_name LIMIT 100`, like, like, like);
};

export const loadDrug = (db, drugId) => q.get(db, 'SELECT * FROM drugs WHERE id = ? AND active = 1', drugId);

export const drugByCode = (db, code) => q.get(db, 'SELECT * FROM drugs WHERE code = ?', String(code || '').trim());

// وصف العبوة للعرض: «علبة 30 قرص» / «زجاجة 100 مل»
export const packLabel = (drug) => {
  const mode = unitMode(drug);
  if (mode === 'drops') return `${drug.pack_type || 'زجاجة'} ${drug.pack_size} مل (${packCapacity(drug)} قطرة)`;
  return `${drug.pack_type || 'علبة'} ${drug.pack_size} ${drug.unit_label || ''}`.trim();
};
