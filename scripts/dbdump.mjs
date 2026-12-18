// بيطلع نسخة نصية من كل بيانات البذور لمقارنة SQLite مع Postgres
// الاستخدام: DB_DRIVER=pg DATABASE_URL=... node scripts/dbdump.mjs > dump.json
import fs from 'node:fs';
import { openDb, migrate, q, ALL_TABLES } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';

const url = process.env.DATABASE_URL || '';
const driver = process.env.DB_DRIVER || (url ? 'pg' : 'sqlite');
const db = openDb(':memory:', { databaseUrl: url, driver });
migrate(db);
await seed(db, { password: 'Pilot@12345', providerPassword: 'Provider@2026' });

const skip = new Set(['sessions']);
const out = {};
for (const t of ALL_TABLES) {
  if (skip.has(t)) continue;
  const cols = db.driver === 'pg'
    ? db.query('SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position', [t]).rows.map((x) => x.column_name)
    : db.prepare(`PRAGMA table_info(${t})`).all().map((c) => String(c.name));
  const order = cols.includes('id') ? 'id' : cols[0];
  const rows = q.all(db, `SELECT * FROM ${t} ORDER BY ${order}`);
  out[t] = { columns: cols, rows };
}
console.log(JSON.stringify(out, null, 1));
db.close();
