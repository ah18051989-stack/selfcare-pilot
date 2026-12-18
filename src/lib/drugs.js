import { q } from '../db/index.js';
import { nextCode } from './codes.js';
import { computeClaim } from './money.js';

export const DRUG_FORMS = ['Tablets', 'Capsules', 'Syrup', 'Eye drops', 'Ointment', 'Injection', 'Inhaler'];
export const PACK_TYPES = ['Box', 'Strip', 'Bottle', 'Tube'];
export const UNIT_LABELS = ['Tablet', 'Capsule', 'ml', 'Drop', 'Dose', 'Gram'];

export const nextDrugCode = (db) => nextCode(db, { table: 'drugs', column: 'code', prefix: 'DRG' });

// Unit type: solid units / liquid in ml / drops
export const unitMode = (drug) => {
  const label = String(drug.unit_label || '');
  if (label === 'Drop') return 'drops';
  if (label === 'ml') return 'liquid';
  return 'units';
};

// Pack capacity in base units (tablet/ml/drop)
export const packCapacity = (drug) => {
  const packSize = Number(drug.pack_size || 0);
  if (unitMode(drug) === 'drops') {
    return packSize * Number(drug.drops_per_ml || 20);
  }
  return packSize;
};

// Dose calculation: dose × times × days = total units, and the number of full packs (rounded up)
export function computePack(drug, { dosePerIntake = 1, timesPerDay = 1, days = 1 } = {}) {
  const dose = Math.max(0.01, Number(dosePerIntake) || 1);
  const times = Math.max(1, Math.min(24, Number(timesPerDay) || 1));
  const durationDays = Math.max(1, Math.min(365, Number(days) || 1));
  const totalUnits = Math.ceil(dose * times * durationDays);
  const capacity = Math.max(1, packCapacity(drug));
  const packs = Math.max(1, Math.ceil(totalUnits / capacity));
  return {
    mode: unitMode(drug),
    unitLabel: drug.unit_label || 'Unit',
    packType: drug.pack_type || 'Box',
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

// The member share on a drug line: the same formula as claims (computeClaim) per pack, capped per line
export function lineShare(drug, packs = 1, loadingBps = 0) {
  const contract = Number(drug.contract_price_piasters);
  const publicPrice = Number(drug.public_price_piasters) || contract;
  const calc = computeClaim({
    invoicePiasters: publicPrice,
    contractPricePiasters: contract,
    patientShareBps: Number(drug.patient_share_bps || 0),
    patientShareCapPiasters: drug.patient_share_cap_piasters === null || drug.patient_share_cap_piasters === undefined
      ? null : Number(drug.patient_share_cap_piasters),
    adminFeeBps: 0,
    loadingBps,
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

// Pack description for display: "Box of 30 tablets" / "Bottle of 100 ml"
export const packLabel = (drug) => {
  const mode = unitMode(drug);
  if (mode === 'drops') return `${drug.pack_type || 'Bottle'} ${drug.pack_size} ml (${packCapacity(drug)} drops)`;
  return `${drug.pack_type || 'Box'} ${drug.pack_size} ${drug.unit_label || ''}`.trim();
};
