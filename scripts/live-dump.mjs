// نسخة كاملة من بيانات الإنتاج قبل أي مسح
import pg from 'pg';
import fs from 'node:fs';
import { ALL_TABLES } from '../src/db/index.js';
const url = fs.readFileSync('/tmp/dburl.txt','utf8').trim();
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const out = {};
for (const t of ALL_TABLES) {
  try { const r = await c.query(`SELECT * FROM ${t}`); out[t] = r.rows; }
  catch (e) { out[t] = { error: e.message }; }
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const path = `/workspace/demo-dump-${stamp}.json`;
fs.writeFileSync(path, JSON.stringify(out, null, 1));
const counts = Object.entries(out).map(([t, rows]) => `${t}:${Array.isArray(rows) ? rows.length : 'ERR'}`).join(' ');
console.log('dump:', path);
console.log(counts);
await c.end();
