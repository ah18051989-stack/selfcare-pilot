import fs from 'node:fs';
import { openDb, q } from '../src/db/index.js';

const url = fs.readFileSync('/tmp/pg_url.txt', 'utf8').trim().replace('&channel_binding=require', '');
const db = openDb('pg:live', { databaseUrl: url, driver: 'pg' });
try {
  const stats = q.get(db, "SELECT COUNT(*) AS total, SUM(CASE WHEN name_ar IS NULL OR name_ar = '' THEN 1 ELSE 0 END) AS no_ar FROM icd10_codes");
  console.log('stats', JSON.stringify(stats));
  const chapters = q.all(db, 'SELECT chapter, COUNT(*) AS n FROM icd10_codes GROUP BY chapter ORDER BY chapter');
  console.log('chapters', chapters.length, JSON.stringify(chapters[0]));
  const sample = q.all(db, 'SELECT code, name_en, chapter FROM icd10_codes ORDER BY code LIMIT 3');
  console.log('sample', JSON.stringify(sample[0]));
} catch (err) {
  console.log('ERROR', err.message);
}
db.close();
