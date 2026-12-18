import fs from 'node:fs';
import { openDb, migrate, q } from '../src/db/index.js';
import { loadIcd10 } from '../src/db/icd10.js';

// Load the bundled ICD-10 code list into the live database (the demo seed only runs on an empty DB).
// Usage: DATABASE_URL=... node scripts/icd10-load.mjs
const url = process.env.DATABASE_URL
  || (fs.existsSync('/tmp/pg_url.txt') ? fs.readFileSync('/tmp/pg_url.txt', 'utf8').trim().replace('&channel_binding=require', '') : '');
if (!url) {
  console.error('DATABASE_URL is not set and /tmp/pg_url.txt is missing.');
  process.exit(1);
}
const db = openDb('pg:live', { databaseUrl: url, driver: 'pg' });
migrate(db);
const before = q.get(db, 'SELECT COUNT(*) AS n FROM icd10_codes');
const res = loadIcd10(db);
const after = q.get(db, 'SELECT COUNT(*) AS n FROM icd10_codes');
console.log(JSON.stringify({ before: Number(before.n), loaded: res.loaded, after: Number(after.n) }));
db.close();
