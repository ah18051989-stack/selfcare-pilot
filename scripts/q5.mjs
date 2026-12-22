import { openDb, q } from '../src/db/index.js';
const db = openDb('live', { databaseUrl: process.env.DATABASE_URL, driver: 'pg' });
console.log('RAD-MRI', JSON.stringify(q.get(db, "SELECT id, code, annual_limit_count FROM services WHERE code = 'RAD-MRI'")));
console.log('member5', JSON.stringify(q.get(db, 'SELECT id, email, employee_no, policy_id, program_id FROM users WHERE id = 5')));
console.log('drug', JSON.stringify(q.get(db, 'SELECT id, code FROM drugs ORDER BY id LIMIT 1')));
process.exit(0);
