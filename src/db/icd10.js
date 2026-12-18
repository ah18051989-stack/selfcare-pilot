import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q } from './index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataPath = path.join(here, 'datasets', 'icd10.json');

// WHO core ICD-10 (not ICD-10-CM). The dataset is bundled with the app: no external API at runtime.
export function icd10Data() {
  return JSON.parse(fs.readFileSync(dataPath, 'utf8'));
}

// The WHO chapter a code belongs to, derived from the letter and the numeric range.
export function chapterFor(code) {
  const letter = String(code || '').slice(0, 1).toUpperCase();
  const num = Number(String(code || '').slice(1, 3));
  if (letter === 'A' || letter === 'B') return 'Certain infectious and parasitic diseases';
  if (letter === 'C') return 'Neoplasms';
  if (letter === 'D') {
    return num <= 48
      ? 'Neoplasms'
      : 'Diseases of the blood and blood-forming organs and certain disorders involving the immune mechanism';
  }
  if (letter === 'E') return 'Endocrine, nutritional and metabolic diseases';
  if (letter === 'F') return 'Mental and behavioural disorders';
  if (letter === 'G') return 'Diseases of the nervous system';
  if (letter === 'H') return num <= 59 ? 'Diseases of the eye and adnexa' : 'Diseases of the ear and mastoid process';
  if (letter === 'I') return 'Diseases of the circulatory system';
  if (letter === 'J') return 'Diseases of the respiratory system';
  if (letter === 'K') return 'Diseases of the digestive system';
  if (letter === 'L') return 'Diseases of the skin and subcutaneous tissue';
  if (letter === 'M') return 'Diseases of the musculoskeletal system and connective tissue';
  if (letter === 'N') return 'Diseases of the genitourinary system';
  if (letter === 'O') return 'Pregnancy, childbirth and the puerperium';
  if (letter === 'P') return 'Certain conditions originating in the perinatal period';
  if (letter === 'Q') return 'Congenital malformations, deformations and chromosomal abnormalities';
  if (letter === 'R') return 'Symptoms, signs and abnormal clinical and laboratory findings, not elsewhere classified';
  if (letter === 'S' || letter === 'T') return 'Injury, poisoning and certain other consequences of external causes';
  if (letter === 'V' || letter === 'W' || letter === 'X' || letter === 'Y') {
    return 'External causes of morbidity and mortality';
  }
  if (letter === 'Z') return 'Factors influencing health status and contact with health services';
  if (letter === 'U') return 'Codes for special purposes';
  return 'Other';
}

// Load the code list into an empty table. Batched so Postgres accepts it in a few statements.
export function loadIcd10(db, { force = false } = {}) {
  const existing = q.get(db, 'SELECT COUNT(*) AS n FROM icd10_codes');
  if (Number(existing.n) > 0 && !force) return { loaded: 0, already: Number(existing.n) };
  const rows = icd10Data();
  const batchSize = 400;
  let loaded = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const slice = rows.slice(i, i + batchSize);
    const values = [];
    const params = [];
    for (const [code, name] of slice) {
      values.push('(?,?,?,?)');
      params.push(code, name, null, chapterFor(code));
    }
    q.run(db, `INSERT INTO icd10_codes (code, name_en, name_ar, chapter) VALUES ${values.join(',')}`, ...params);
    loaded += slice.length;
  }
  return { loaded, already: 0 };
}

// Search by code prefix or by words in the English name. name_ar stays empty for now.
export function searchIcd10(db, term, limit = 20) {
  const clean = String(term || '').trim();
  if (!clean) return [];
  const max = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const like = `%${clean.toLowerCase()}%`;
  const prefix = `${clean.toUpperCase()}%`;
  return q.all(db, `
    SELECT code, name_en, chapter FROM icd10_codes
    WHERE active = 1 AND (code LIKE ? OR lower(name_en) LIKE ?)
    ORDER BY CASE WHEN code LIKE ? THEN 0 ELSE 1 END, code
    LIMIT ?`, prefix, like, prefix, max);
}

export function getIcd10(db, code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  return q.get(db, 'SELECT code, name_en, chapter FROM icd10_codes WHERE code = ? AND active = 1', clean);
}

// Resolve a code that arrived from a form: empty is allowed (no diagnosis code), anything unknown is rejected.
export function resolveDiagnosisCode(db, raw, { field = 'diagnosis code', required = false } = {}) {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean) {
    if (required) {
      const err = new Error('Choose an ICD-10 diagnosis from the list.');
      err.status = 400;
      throw err;
    }
    return null;
  }
  const hit = getIcd10(db, clean);
  if (!hit) {
    // Suggest the closest codes from the same family so the person can pick a valid one.
    const near = q.all(db, `SELECT code, name_en FROM icd10_codes WHERE code LIKE ? ORDER BY length(code), code LIMIT 3`,
      `${clean.slice(0, 3)}%`).map((r) => `${r.code} — ${r.name_en}`);
    const hint = near.length ? ` Closest codes: ${near.join('; ')}.` : '';
    const err = new Error(`${field} ${clean} is not in the ICD-10 list.${hint}`);
    err.status = 400;
    throw err;
  }
  return hit.code;
}
