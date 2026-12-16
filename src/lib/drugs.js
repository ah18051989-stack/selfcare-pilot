import { q } from '../db/index.js';
import { nextCode } from './codes.js';

export const DRUG_FORMS = ['أقراص', 'كبسولات', 'شراب', 'حقن', 'قطرة', 'كريم', 'بخاخ'];

export const nextDrugCode = (db) => nextCode(db, { table: 'drugs', column: 'code', prefix: 'DRG' });

// تحمّل المشترك على سطر دواء: نسبة من سعر التعاقد بحد أقصى للسطر
export function lineShare(drug, quantity = 1) {
  const contract = Number(drug.contract_price_piasters);
  const unitShare = Math.round(contract * Number(drug.patient_share_bps || 0) / 10000);
  const capped = drug.patient_share_cap_piasters === null || drug.patient_share_cap_piasters === undefined
    ? unitShare
    : Math.min(unitShare, Number(drug.patient_share_cap_piasters));
  return { unitShare: capped, share: capped * quantity };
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
