import { openDb } from '../src/db/index.js';
import { refreshProviderBalance, refreshAnalytics, rebuildApprovalStats } from '../src/lib/balances.js';
const db = openDb('live', { databaseUrl: process.env.DATABASE_URL, driver: 'pg' });
try {
  const r = refreshProviderBalance(db, 1, { reason: 'pg-check' });
  console.log('balance ok:', JSON.stringify({ pid: r.provider_id, balance: r.balance_piasters }));
  console.log('analytics:', JSON.stringify(refreshAnalytics(db)));
  console.log('approval stats:', JSON.stringify(rebuildApprovalStats(db)));
} catch (e) { console.log('ERR', e.message); }
process.exit(0);
