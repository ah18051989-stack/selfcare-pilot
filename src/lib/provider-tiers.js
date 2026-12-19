// فئات مقدمي الخدمة: هرمية — بريميوم بيوصل لكل المقدمين، وجولد لحد الجولد، وسيلفر للسيلفر بس.
// الأسماء والترتيب بيانات في جدول فئات الشبكة، مش ثابتة في الكود.
import { q } from '../db/index.js';

export const DEFAULT_TIERS = [
  { code: 'premium', name: 'Premium', name_ar: 'بريميوم', level: 3 },
  { code: 'gold', name: 'Gold', name_ar: 'جولد', level: 2 },
  { code: 'silver', name: 'Silver', name_ar: 'سيلفر', level: 1 },
];

export function ensureTiers(db) {
  for (const tier of DEFAULT_TIERS) {
    const row = q.get(db, 'SELECT id FROM provider_tiers WHERE code = ?', tier.code);
    if (!row) {
      q.run(db, `INSERT INTO provider_tiers (code, name, name_ar, level, active) VALUES (?,?,?,?,1)`,
        tier.code, tier.name, tier.name_ar, tier.level);
    }
  }
}

export const tiersOf = (db) => q.all(db, 'SELECT * FROM provider_tiers WHERE active = 1 ORDER BY level DESC, id');

export const tierLevel = (db, code) => {
  if (!code) return 0;
  const row = q.get(db, 'SELECT level FROM provider_tiers WHERE code = ?', code);
  return row ? Number(row.level) : 0;
};

// البرنامج بيغطي مقدم الخدمة لو سقف فئة البرنامج >= فئة المقدم
export function programCoversProvider(db, program, provider) {
  const ceiling = tierLevel(db, program && program.tier_ceiling);
  if (!ceiling) return true; // برنامج من غير سقف = مفتوح لكل المقدمين
  return tierLevel(db, provider && provider.tier) <= ceiling;
}

// مقدم الخدمة بره سقف فئة برنامج المشترك: بيرجع سبب واضح، أو null لو مغطى
export function tierBlockedReason(db, member, provider) {
  if (!member || !member.program_id || !provider) return null;
  const program = q.get(db, 'SELECT * FROM policy_programs WHERE id = ?', member.program_id);
  if (!program || !program.tier_ceiling) return null;
  if (programCoversProvider(db, program, provider)) return null;
  const tierRow = q.get(db, 'SELECT name_ar, name FROM provider_tiers WHERE code = ?', provider.tier || '');
  const ceilingRow = q.get(db, 'SELECT name_ar, name FROM provider_tiers WHERE code = ?', program.tier_ceiling);
  const providerTier = tierRow ? (tierRow.name_ar || tierRow.name) : (provider.tier || '—');
  const ceiling = ceilingRow ? (ceilingRow.name_ar || ceilingRow.name) : program.tier_ceiling;
  return `${provider.name} فئته ${providerTier}، وبرنامجك ${program.name_ar || program.name} بيغطي لحد فئة ${ceiling} — الطلب اترفض أوتوماتيك لأن مقدم الخدمة بره تغطية برنامجك.`;
}
