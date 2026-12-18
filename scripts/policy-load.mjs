// Load the demo company, policy and contract into a live database.
// Usage: DATABASE_URL=postgres://... node scripts/policy-load.mjs
// Never opens ':memory:' against a live database (that path resets every table).
import fs from 'node:fs';
import { openDb, q, migrate } from '../src/db/index.js';
import { nowIso } from '../src/lib/dates.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required.');
  process.exit(1);
}

const db = openDb('pg:live', { databaseUrl: url });
migrate(db);

const day = (offset) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

let company = q.get(db, 'SELECT * FROM companies ORDER BY id LIMIT 1');
if (!company) {
  const ins = q.run(db, `INSERT INTO companies (name, code, contact_email, phone, created_at) VALUES (?,?,?,?,?)`,
    'Nile Industries', 'NILE', 'hr@nile-industries.example', '+20 100 000 0000', nowIso());
  company = q.get(db, 'SELECT * FROM companies WHERE id = ?', ins.lastId);
  console.log('company created:', company.name);
} else {
  console.log('company exists:', company.name);
}

let policy = q.get(db, 'SELECT * FROM policies WHERE company_id = ? ORDER BY id LIMIT 1', company.id);
if (!policy) {
  const ins = q.run(db, `INSERT INTO policies
    (company_id, policy_no, name, start_date, end_date, term_months, auto_renew, status, pool_piasters, pool_used_piasters, notes, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?, 'active', ?, 0, ?, ?, ?)`,
  company.id, 'POL-2026-0001', 'Nile Industries — Gold plan', day(-60), day(305), 12, 1, 5000000,
  'Demo contract. The real contract comes from the client.', nowIso(), nowIso());
  policy = q.get(db, 'SELECT * FROM policies WHERE id = ?', ins.lastId);
  console.log('policy created:', policy.policy_no, policy.start_date, '→', policy.end_date);
} else {
  console.log('policy exists:', policy.policy_no, policy.start_date, '→', policy.end_date);
}

const coveredCategories = ['Outpatient clinics', 'Labs', 'Imaging', 'Surgery', 'Drugs', 'Physiotherapy'];
for (const category of coveredCategories) {
  const existing = q.get(db, "SELECT id FROM policy_coverages WHERE policy_id = ? AND scope = 'category' AND category = ?", policy.id, category);
  if (!existing) {
    q.run(db, `INSERT INTO policy_coverages (policy_id, scope, category, coverage) VALUES (?, 'category', ?, 'covered')`, policy.id, category);
  }
}
const immunology = q.get(db, "SELECT id FROM policy_coverages WHERE policy_id = ? AND scope = 'category' AND category = 'Immunology'", policy.id);
if (!immunology) {
  q.run(db, `INSERT INTO policy_coverages (policy_id, scope, category, coverage, note)
             VALUES (?, 'category', 'Immunology', 'excluded', 'Immunology therapy is excluded from this plan.')`, policy.id);
}

// The demo member belongs to this policy; the account is male so the women-only rule is visible.
const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
if (member) {
  q.run(db, "UPDATE users SET policy_id = ?, gender = COALESCE(gender, 'male') WHERE id = ?", policy.id, member.id);
  console.log('member linked:', member.email, 'gender:', q.get(db, 'SELECT gender FROM users WHERE id = ?', member.id).gender);
}

// A policy owner account, so the exceptions inbox has an owner.
const owner = q.get(db, "SELECT * FROM users WHERE role = 'policy_owner' LIMIT 1");
if (!owner) {
  const admin = q.get(db, "SELECT password_hash FROM users WHERE email = 'admin@demo.local'");
  const ins = q.run(db, `INSERT INTO users (email, password_hash, full_name, role, policy_id, active, created_at)
                         VALUES (?,?,?,?,?,1,?)`,
  'policy@demo.local', admin ? admin.password_hash : 'x', 'Nadia Kamal', 'policy_owner', policy.id, nowIso());
  q.run(db, 'UPDATE users SET policy_id = ? WHERE id = ?', policy.id, ins.lastId);
  console.log('policy owner created: policy@demo.local (same password as the admin demo account)');
} else {
  q.run(db, 'UPDATE users SET policy_id = ? WHERE id = ?', policy.id, owner.id);
  console.log('policy owner exists:', owner.email);
}


// The two demo services the policy story needs: an excluded category and a women-only service.
const demoServices = [
  ['IMMUNO-01', 'Immunology therapy session', 'Immunology', 250000, 1500, 40000, 500, 'Specialist immunology therapy session', 'Session', 1, 6, 'any'],
  ['OBGYN-US', 'OB/GYN ultrasound', 'Outpatient clinics', 60000, 2000, 12000, 500, 'Pelvic ultrasound at the OB/GYN clinic', 'Scan', 0, 6, 'female'],
];
for (const [code, name, category, price, shareBps, cap, adminBps, description, unit, pre, limit, gender] of demoServices) {
  const existing = q.get(db, 'SELECT * FROM services WHERE code = ?', code);
  if (!existing) {
    q.run(db, `INSERT INTO services
      (code, name, category, description, unit, requires_preapproval, annual_limit_count,
       contract_price_piasters, patient_share_bps, patient_share_cap_piasters, admin_fee_bps, gender_restriction, active)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)`,
    code, name, category, description, unit, pre, limit, price, shareBps, cap, adminBps, gender);
    console.log('service created:', code);
  } else if (existing.gender_restriction !== gender) {
    q.run(db, 'UPDATE services SET gender_restriction = ? WHERE id = ?', gender, existing.id);
    console.log('service updated:', code, 'gender', gender);
  }
}

// Women-only demo service
const obgyn = q.get(db, "SELECT * FROM services WHERE code = 'OBGYN-US'");
if (obgyn) {
  q.run(db, "UPDATE services SET gender_restriction = 'female' WHERE id = ?", obgyn.id);
  console.log('women-only service flagged:', obgyn.code);
}

const summary = {
  company: company.name,
  policy: policy.policy_no,
  rules: q.get(db, 'SELECT COUNT(*) AS c FROM policy_coverages WHERE policy_id = ?', policy.id).c,
  members: q.get(db, 'SELECT COUNT(*) AS c FROM users WHERE policy_id = ?', policy.id).c,
  pool: policy.pool_piasters,
};
console.log(JSON.stringify(summary));
db.close();
