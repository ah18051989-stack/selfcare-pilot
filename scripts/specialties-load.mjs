import fs from 'node:fs';
import { openDb, migrate, q } from '../src/db/index.js';

// Load the fixed specialty list into the live database and attach the seeded doctors to their specialty.
// Safe to run repeatedly: it only inserts what is missing.
// Usage: DATABASE_URL=... node scripts/specialties-load.mjs
const url = process.env.DATABASE_URL
  || (fs.existsSync('/tmp/pg_url.txt') ? fs.readFileSync('/tmp/pg_url.txt', 'utf8').trim().replace('&channel_binding=require', '') : '');
if (!url) {
  console.error('DATABASE_URL is not set and /tmp/pg_url.txt is missing.');
  process.exit(1);
}
const db = openDb('pg:live', { databaseUrl: url, driver: 'pg' });
migrate(db);

const SPECIALTIES = [
  'Orthopedics', 'Internal Medicine', 'Pediatrics', 'Cardiology', 'Dermatology', 'ENT',
  'Ophthalmology', 'OB/GYN', 'General Surgery', 'Neurology', 'Psychiatry', 'Urology',
  'Physiotherapy', 'Radiology', 'Lab Medicine', 'General Practice',
];
let inserted = 0;
for (const name of SPECIALTIES) {
  const hit = q.get(db, 'SELECT id FROM specialties WHERE name = ?', name);
  if (!hit) {
    q.run(db, 'INSERT INTO specialties (name) VALUES (?)', name);
    inserted += 1;
  }
}

// Attach the demo doctors to their specialty (by name prefix, only when they have none yet)
const doctorMap = [
  ['Dr. Ahmed Samir', 'Orthopedics'],
  ['Dr. Mona Fathy', 'Internal Medicine'],
];
let linked = 0;
for (const [doctorName, specialtyName] of doctorMap) {
  const spec = q.get(db, 'SELECT id FROM specialties WHERE name = ?', specialtyName);
  if (!spec) continue;
  const doctor = q.get(db, "SELECT id FROM providers WHERE type = 'doctor' AND name = ?", doctorName);
  if (doctor) {
    q.run(db, 'UPDATE providers SET specialty_id = ? WHERE id = ? AND specialty_id IS NULL', spec.id, doctor.id);
    linked += 1;
  }
}

const total = q.get(db, 'SELECT COUNT(*) AS n FROM specialties');
const withSpec = q.get(db, 'SELECT COUNT(*) AS n FROM providers WHERE specialty_id IS NOT NULL');
console.log(JSON.stringify({ inserted, linked, specialties: Number(total.n), providersWithSpecialty: Number(withSpec.n) }));
db.close();
