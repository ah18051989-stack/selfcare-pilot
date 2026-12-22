import { openDb, q } from '../src/db/index.js';
const db = openDb('live', { databaseUrl: process.env.DATABASE_URL, driver: 'pg' });
const rows = q.all(db, `SELECT s.code, s.annual_limit_count AS lim, ar.member_id, u.full_name, COUNT(*) AS used
  FROM approval_requests ar JOIN services s ON s.id = ar.service_id JOIN users u ON u.id = ar.member_id
  WHERE s.annual_limit_count IS NOT NULL
  GROUP BY s.code, s.annual_limit_count, ar.member_id, u.full_name
  HAVING COUNT(*) >= s.annual_limit_count ORDER BY used DESC LIMIT 6`);
console.log(JSON.stringify(rows));
const claim = q.get(db, `SELECT c.id, c.claim_no FROM claims c WHERE c.billable_piasters > 0 ORDER BY c.id DESC LIMIT 1`);
console.log('claim', JSON.stringify(claim));
process.exit(0);
