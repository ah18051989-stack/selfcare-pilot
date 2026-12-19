import pg from 'pg';
import fs from 'fs';
const AR = {
 'CONSULT-01': 'كشف تخصصي', 'LAB-CBC': 'صورة دم كاملة (CBC)', 'RAD-MRI': 'رنين مغناطيسي على المخ',
 'SURG-APP': 'استئصال الزائدة الدودية', 'DRUG-30': 'روشتة شهرية للأمراض المزمنة', 'PHYSIO-06': 'علاج طبيعي — 6 جلسات',
 'OBGYN-US': 'سونار نساء وتوليد', 'IMMUNO-01': 'جلسة علاج مناعي', 'DENT-FILL': 'حشو أسنان',
 'DENT-EXT': 'خلع سن', 'DENT-RCT': 'علاج عصب سن', 'DENT-CROWN': 'تاج سن',
};
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt','utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
for (const [code, name] of Object.entries(AR)) {
  await db.query('UPDATE services SET name_ar = $1 WHERE code = $2', [name, code]);
}
console.log((await db.query("SELECT code, name, name_ar FROM services ORDER BY code")).rows);
await db.end();
