import { openDb, q } from '../src/db/index.js';
import { rebuildApprovalStats, rebuildProviderBalances } from '../src/lib/balances.js';
const db = openDb('live', { databaseUrl: process.env.DATABASE_URL, driver: 'pg' });
const noinv = q.all(db, 'SELECT id, claim_no, status FROM claims WHERE invoice_no IS NULL');
console.log('بدون فاتورة:', JSON.stringify(noinv));
for (const c of noinv) {
  q.run(db, 'UPDATE claims SET invoice_no = ?, updated_at = ? WHERE id = ?', 'EINV-' + String(c.claim_no).replace('CLM-', ''), new Date().toISOString(), c.id);
}
const st = rebuildApprovalStats(db);
console.log('stats match:', st.match, JSON.stringify(st.exact));
const bal = rebuildProviderBalances(db, { reason: 'post-reseed' });
console.log('balances mismatches:', bal.mismatches.length, 'of', bal.providers);
const c = q.get(db, `SELECT (SELECT COUNT(*) FROM users) u, (SELECT COUNT(*) FROM claims) cl, (SELECT COUNT(*) FROM approval_requests) r,
  (SELECT COUNT(*) FROM claims WHERE invoice_no IS NULL) noinv`);
console.log('counts:', JSON.stringify(c));
process.exit(0);
