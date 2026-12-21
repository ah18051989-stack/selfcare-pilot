import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
const db = openDb(':memory:'); migrate(db);
const r = await seed(db, { quiet: true });
console.log('seed', JSON.stringify(r));
const counts = {
  companies: 'SELECT COUNT(*) c FROM companies', policies: 'SELECT COUNT(*) c FROM policies',
  programs: 'SELECT COUNT(*) c FROM policy_programs', members: "SELECT COUNT(*) c FROM users WHERE role='member'",
  providers: 'SELECT COUNT(*) c FROM providers', requests: 'SELECT COUNT(*) c FROM approval_requests',
  claims: 'SELECT COUNT(*) c FROM claims', batches: 'SELECT COUNT(*) c FROM claim_batches',
  dispenses: 'SELECT COUNT(*) c FROM dispenses', visits: 'SELECT COUNT(*) c FROM visits',
  no_invoice: 'SELECT COUNT(*) c FROM claims WHERE invoice_no IS NULL',
  members_no_program: "SELECT COUNT(*) c FROM users WHERE role='member' AND program_id IS NULL",
  services_copay: 'SELECT COUNT(*) c FROM services WHERE patient_share_bps > 0',
};
for (const [k, sql] of Object.entries(counts)) console.log(k, q.get(db, sql).c);
