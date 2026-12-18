// نسخة احتياطية بسيطة من قاعدة البيانات باستخدام VACUUM INTO
// الاستخدام:  node scripts/backup.mjs        (أو: npm run backup)
// المتغيرات: DATA_DIR (افتراضي /data أو ./data) — BACKUP_KEEP_DAYS (افتراضي 14)
import fs from 'node:fs';
import path from 'node:path';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch { console.error('محتاج Node.js 22.5 أو أحدث.'); process.exit(1); }

// على Postgres (Neon) النسخ الاحتياطي مسؤولية المنصة: فروع واسترجاع لنقطة زمنية.
// السكربت بيشتغل محليًا على SQLite للتطوير.
if (process.env.DATABASE_URL) {
  console.log('قاعدة البيانات على Postgres (Neon): النسخ الاحتياطي والاسترجاع بيتعملوا من لوحة Neon (Branches / Point-in-time restore). مفيش نسخ محلي.');
  process.exit(0);
}

const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const dbPath = process.env.DB_PATH || path.join(dataDir, 'selfcare.db');
const outDir = process.env.BACKUP_DIR || path.join(dataDir, 'backups');
const keepDays = Number(process.env.BACKUP_KEEP_DAYS || 14);

if (!fs.existsSync(dbPath)) {
  console.error(`ملف قاعدة البيانات مش موجود: ${dbPath}`);
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const target = path.join(outDir, `selfcare-${stamp}.db`);

const db = new DatabaseSync(dbPath);
try {
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
} finally {
  db.close();
}

const size = fs.statSync(target).size;
console.log(`تم إنشاء نسخة احتياطية: ${target} (${(size / 1024).toFixed(0)} كيلوبايت)`);

// تنظيف النسخ الأقدم من المدة المحددة
const cutoff = Date.now() - keepDays * 24 * 3600 * 1000;
let removed = 0;
for (const f of fs.readdirSync(outDir)) {
  if (!f.startsWith('selfcare-') || !f.endsWith('.db')) continue;
  const full = path.join(outDir, f);
  if (fs.statSync(full).mtimeMs < cutoff) { fs.unlinkSync(full); removed += 1; }
}
if (removed) console.log(`تم حذف ${removed} نسخة قديمة (أقدم من ${keepDays} يوم).`);
