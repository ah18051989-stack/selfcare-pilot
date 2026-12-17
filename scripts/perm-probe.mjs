// إثبات عملي: هل حساب بصلاحية «عرض بس» على الطلبات يقدر ياخد قرار؟
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const db = openDb(':memory:');
migrate(db);
await seed(db, { password: 'Pilot@12345' });
const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
const app = createApp({ db, config });
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;

// مستخدم بصلاحية عرض بس على الطلبات (قالب «استقبال موافقات»)
const hash = q.get(db, "SELECT password_hash FROM users WHERE email = 'approvals@demo.local'").password_hash;
q.run(db, `INSERT INTO users (email, password_hash, full_name, role, permissions, active, created_at)
           VALUES (?,?,?,?,?,1,?)`, 'reception@demo.local', hash, 'استقبال موافقات', 'approvals',
JSON.stringify({ requests: 'view' }), new Date().toISOString());

const jar = new Map();
let csrf = '';
const req = async (p, opt = {}) => {
  const h = {};
  if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  let body;
  if (opt.form) {
    body = new URLSearchParams({ _csrf: csrf, ...opt.form }).toString();
    h['content-type'] = 'application/x-www-form-urlencoded';
  }
  const r = await fetch(base + p, { method: opt.method || 'GET', headers: h, body, redirect: 'manual' });
  for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) {
    const pr = c.split(';')[0]; const i = pr.indexOf('=');
    jar.set(pr.slice(0, i), pr.slice(i + 1));
  }
  const t = await r.text();
  const m = t.match(/name="_csrf" value="([^"]+)"/);
  if (m) csrf = m[1];
  return { s: r.status, l: r.headers.get('location'), t };
};
await req('/login');
await req('/login', { method: 'POST', form: { email: 'reception@demo.local', password: 'Pilot@12345' } });
const list = await req('/approvals');
const rid = (list.t.match(/\/approvals\/(\d+)"/) || [])[1];
console.log('view-only list:', list.s, 'request:', rid);
const decide = await req(`/approvals/${rid}/decide`, { method: 'POST', form: { action: 'approve', reason: '' } });
console.log('decide by view-only user:', decide.s, decide.l || '');
const after = q.get(db, 'SELECT status, decided_by FROM approval_requests WHERE id = ?', Number(rid));
console.log('request status after:', after.status, 'decided_by:', after.decided_by);

// نفس الاختبار على المساعد: إنشاء طلب لمشترك بصلاحية عرض بس
q.run(db, "UPDATE users SET permissions = ? WHERE email = 'member@demo.local'", JSON.stringify({ requests: 'view' }));
const jar2 = new Map();
let csrf2 = '';
const req2 = async (p, opt = {}) => {
  const h = {};
  if (jar2.size) h.cookie = [...jar2].map(([k, v]) => `${k}=${v}`).join('; ');
  let body;
  if (opt.form) {
    body = new URLSearchParams({ _csrf: csrf2, ...opt.form }).toString();
    h['content-type'] = 'application/x-www-form-urlencoded';
  }
  const r = await fetch(base + p, { method: opt.method || 'GET', headers: h, body, redirect: 'manual' });
  for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) {
    const pr = c.split(';')[0]; const i = pr.indexOf('=');
    jar2.set(pr.slice(0, i), pr.slice(i + 1));
  }
  const t = await r.text();
  const m = t.match(/name="_csrf" value="([^"]+)"/);
  if (m) csrf2 = m[1];
  return { s: r.status, l: r.headers.get('location'), t };
};
await req2('/login');
await req2('/login', { method: 'POST', form: { email: 'member@demo.local', password: 'Pilot@12345' } });
const svc = q.get(db, "SELECT * FROM services WHERE code = 'CONSULT-01'");
const prov = q.get(db, "SELECT * FROM providers WHERE type = 'clinic'");
const create = await req2('/member/requests', {
  method: 'POST',
  form: { service_id: String(svc.id), provider_id: String(prov.id), medical_recommendation: 'اختبار صلاحية عرض بس', estimated_amount: '450' },
});
console.log('member POST /member/requests with view-only perms:', create.s, create.l || '');

server.close();
process.exit(0);
