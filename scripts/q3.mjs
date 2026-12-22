import { openDb, q } from '../src/db/index.js';
const db = openDb('live', { databaseUrl: process.env.DATABASE_URL, driver: 'pg' });
const rows = q.all(db, `SELECT email, role, active, full_name, permissions,
  (SELECT type FROM providers p WHERE p.id = users.provider_id) AS provider_type
  FROM users ORDER BY role, email`);
for (const r of rows) console.log(String(r.email).padEnd(30), String(r.role).padEnd(12), 'active=' + r.active, r.provider_type || '');
console.log('total', rows.length);
process.exit(0);
