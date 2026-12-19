// مشتركين تابعين للديمو على القاعدة الحية: زوجة وابن على وثيقة Nile Industries
import bcrypt from 'bcryptjs';
import { openDb, q } from '../src/db/index.js';

const db = openDb('live', { driver: 'pg', databaseUrl: process.env.DATABASE_URL, reset: false });
const policy = q.get(db, 'SELECT id FROM policies ORDER BY id LIMIT 1');
const principal = q.get(db, "SELECT employee_no FROM users WHERE email = 'member@demo.local'");
const hash = await bcrypt.hash('Pilot@12345', 10);
const people = [
  ['hala.ibrahim@demo.local', 'Hala Ibrahim', 'NILE-1001-D1', 'spouse', 'female'],
  ['youssef.ibrahim@demo.local', 'Youssef Ibrahim', 'NILE-1001-D2', 'child', 'male'],
];
for (const [email, name, emp, type, gender] of people) {
  if (q.get(db, 'SELECT id FROM users WHERE email = ?', email)) { console.log('exists', email); continue; }
  q.run(db, `INSERT INTO users (email, password_hash, full_name, role, employee_no, policy_id, gender,
             subscriber_type, principal_employee_no, locale)
             VALUES (?,?,?,'member',?,?,?,?,?, 'ar')`,
  email, hash, name, emp, policy.id, gender, type, principal.employee_no);
  console.log('added', name, type);
}
const counts = q.all(db, `SELECT subscriber_type, COUNT(*) AS n FROM users WHERE policy_id = ? AND role = 'member'
  GROUP BY subscriber_type`, policy.id);
console.log(counts);
process.exit(0);
