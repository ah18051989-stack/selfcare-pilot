// استرجاع نسخة البيانات من dump — إدخال دفعات مع إعادة محاولة حسب ترتيب المفاتيح
import pg from 'pg';
import fs from 'node:fs';
import { ALL_TABLES } from '../src/db/index.js';
const file = process.argv[2];
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const c = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt','utf8').trim(), ssl: { rejectUnauthorized: false } });
await c.connect();
await c.query(`TRUNCATE ${ALL_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
const order = [...ALL_TABLES].reverse();
const queue = order.filter((t) => Array.isArray(data[t]) && data[t].length);
const CHUNK = 400;
let pass = 0; let inserted = 0;
while (queue.length && pass < 8) {
  pass += 1;
  const next = [];
  for (const t of queue) {
    const rows = data[t];
    const cols = Object.keys(rows[0]);
    const colList = cols.map((x) => `"${x}"`).join(',');
    let ok = true;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const vals = []; const ph = [];
      let n = 1;
      for (const row of slice) {
        ph.push('(' + cols.map(() => '$' + (n++)).join(',') + ')');
        for (const col of cols) vals.push(row[col]);
      }
      try {
        await c.query(`INSERT INTO ${t} (${colList}) VALUES ${ph.join(',')}`, vals);
        inserted += slice.length;
      } catch (e) { ok = false; break; }
    }
    if (!ok) next.push(t);
  }
  console.log('pass', pass, '| inserted', inserted, '| tables left', next.length);
  if (next.length === queue.length) { console.log('stuck on:', next.join(',')); break; }
  queue.length = 0; queue.push(...next);
}
for (const t of ALL_TABLES) {
  const cols = Array.isArray(data[t]) && data[t][0] ? Object.keys(data[t][0]) : [];
  if (cols.includes('id')) await c.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM ${t}), 1))`).catch(() => {});
}
console.log('total inserted:', inserted, '| tables still failing:', queue.length);
await c.end();
