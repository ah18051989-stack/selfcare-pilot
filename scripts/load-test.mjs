// اختبار حمل حقيقي على نسخة اختبار محلية: حجم 50 ألف مشترك / 5 آلاف مقدم / مطالبات صناعية
// ثم 100 مستخدم متزامن على أهم الشاشات، وقياس p50/p95/p99 لكل شاشة.
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';

const MEMBERS = Number(process.env.LT_MEMBERS || 50000);
const PROVIDERS = Number(process.env.LT_PROVIDERS || 5000);
const CLAIMS = Number(process.env.LT_CLAIMS || 200000);
const CONCURRENCY = Number(process.env.LT_CONCURRENCY || 100);
const SECONDS = Number(process.env.LT_SECONDS || 30);

const t0 = Date.now();
const db = openDb(':memory:');
migrate(db);
await seed(db, { quiet: true });
console.log('seed ok', ((Date.now() - t0) / 1000).toFixed(1) + 's');

const policyId = q.get(db, 'SELECT id FROM policies ORDER BY id LIMIT 1').id;
const programId = q.get(db, 'SELECT id FROM policy_programs ORDER BY id LIMIT 1')?.id ?? null;
const serviceIds = q.all(db, 'SELECT id FROM services WHERE active = 1').map((r) => r.id);
const hash = q.get(db, 'SELECT password_hash FROM users WHERE email = ?', 'admin@demo.local').password_hash;

// ===== بيانات صناعية =====
db.exec('BEGIN');
const insUser = db.prepare(`INSERT INTO users (email, password_hash, full_name, role, employee_no, policy_id, program_id, locale, active)
  VALUES (?,?,?,?,?,?,?, 'ar', 1)`);
for (let i = 0; i < MEMBERS; i += 1) {
  insUser.run(`member${i}@load.test`, hash, `مشترك ${i}`, 'member', `EMP${100000 + i}`, policyId, programId);
}
const insProv = db.prepare(`INSERT INTO providers (name, type, city, tier, active) VALUES (?,?,?,?,1)`);
const types = ['hospital', 'clinic', 'lab', 'pharmacy', 'scan', 'doctor'];
for (let i = 0; i < PROVIDERS; i += 1) {
  insProv.run(`مقدم ${i}`, types[i % types.length], 'Cairo', i % 3 === 0 ? 'premium' : (i % 3 === 1 ? 'gold' : 'silver'));
}
console.log('members+providers ok', ((Date.now() - t0) / 1000).toFixed(1) + 's');

const firstMember = q.get(db, "SELECT min(id) AS m FROM users WHERE role = 'member'").m;
const firstProv = q.get(db, 'SELECT min(id) AS m FROM providers').m;
const insReq = db.prepare(`INSERT INTO approval_requests (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters, status)
  VALUES (?,?,?,?,?,?, 'approved')`);
const insClaim = db.prepare(`INSERT INTO claims (claim_no, approval_request_id, member_id, provider_id, service_id, status, invoice_no, invoice_amount_piasters, unit_price_piasters, billable_piasters, admin_fee_piasters, patient_share_piasters, net_payable_piasters, paid_piasters)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
console.log('inserting claims...');
const statuses = ['calculated', 'partially_paid', 'paid', 'received'];
for (let i = 0; i < CLAIMS; i += 1) {
  const memberId = firstMember + (i % MEMBERS);
  const provId = firstProv + (i % PROVIDERS);
  const svc = serviceIds[i % serviceIds.length];
  const reqNo = `LTR-${i}`;
  insReq.run(reqNo, memberId, svc, provId, 'حمل', 50000);
  const reqId = q.get(db, 'SELECT last_insert_rowid() AS id').id;
  const st = statuses[i % statuses.length];
  insClaim.run(`LTC-${i}`, reqId, memberId, provId, svc, st, `INV-${i}`, 60000, 50000, 50000, 2000, 10000, 48000, st === 'paid' ? 48000 : 0);
}
db.exec('COMMIT');
console.log('claims ok', CLAIMS, ((Date.now() - t0) / 1000).toFixed(1) + 's');

// ===== تشغيل التطبيق =====
const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config.js');
const app = createApp({ db, config: loadConfig({ dbPath: ':memory:' }) });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const login = async (email, password) => {
  const jar = new Map(); let csrf = '';
  const absorb = (res) => { for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); } };
  const hdr = () => { const h = {}; if (jar.size) h.cookie = [...jar].map(([k, v]) => k + '=' + v).join('; '); return h; };
  let res = await fetch(base + '/login', { headers: hdr(), redirect: 'manual' }); absorb(res);
  const html = await res.text();
  csrf = (html.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
  res = await fetch(base + '/login', { method: 'POST', headers: { ...hdr(), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, email, password }).toString(), redirect: 'manual' });
  absorb(res);
  return hdr;
};

const SCREENS = [
  ['/admin', 'admin@demo.local', 'Pilot@12345'],
  ['/admin/users', 'admin@demo.local', 'Pilot@12345'],
  ['/admin/users?q=EMP1001', 'admin@demo.local', 'Pilot@12345'],
  ['/admin/providers', 'admin@demo.local', 'Pilot@12345'],
  ['/programs', 'admin@demo.local', 'Pilot@12345'],
  ['/claims', 'claims@demo.local', 'Pilot@12345'],
  ['/payments', 'claims@demo.local', 'Pilot@12345'],
  ['/settlement', 'claims@demo.local', 'Pilot@12345'],
  ['/approvals', 'approvals@demo.local', 'Pilot@12345'],
  ['/member', 'member@demo.local', 'Pilot@12345'],
  ['/perform', 'hospital@demo.local', 'Provider@2026'],
  ['/portal/prices', 'hospital@demo.local', 'Provider@2026'],
];
const jarCache = new Map();
for (const [, email, pass] of SCREENS) {
  if (!jarCache.has(email)) jarCache.set(email, await login(email, pass));
}
console.log('logins ok', ((Date.now() - t0) / 1000).toFixed(1) + 's');

const stats = new Map(SCREENS.map(([p]) => [p, []]));
const errors = new Map();
let stopAt = Date.now() + SECONDS * 1000;

const worker = async (idx) => {
  let i = idx;
  while (Date.now() < stopAt) {
    const [path, email] = SCREENS[i % SCREENS.length]; i += 1;
    const hdr = jarCache.get(email);
    const t = process.hrtime.bigint();
    try {
      const res = await fetch(base + path, { headers: hdr(), redirect: 'manual', signal: AbortSignal.timeout(15000) });
      await res.arrayBuffer();
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      if (res.status !== 200) errors.set(path, (errors.get(path) || 0) + 1);
      stats.get(path).push(ms);
    } catch (e) {
      errors.set(path, (errors.get(path) || 0) + 1);
    }
  }
};

await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i)));
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

console.log('\n== نتائج الحمل: ' + MEMBERS + ' مشترك / ' + PROVIDERS + ' مقدم / ' + CLAIMS + ' مطالبة / ' + CONCURRENCY + ' مستخدم متزامن / ' + SECONDS + ' ث ==');
console.log('screen'.padEnd(26), 'req'.padStart(6), 'err'.padStart(5), 'p50'.padStart(8), 'p95'.padStart(8), 'p99'.padStart(8), 'max'.padStart(8));
for (const [path] of SCREENS) {
  const arr = stats.get(path);
  console.log(path.padEnd(26), String(arr.length).padStart(6), String(errors.get(path) || 0).padStart(5),
    pct(arr, 50).toFixed(0).padStart(8), pct(arr, 95).toFixed(0).padStart(8), pct(arr, 99).toFixed(0).padStart(8), pct(arr, 100).toFixed(0).padStart(8));
}
const all = [...stats.values()].flat();
console.log('إجمالي الطلبات:', all.length, '| p95 كلي:', pct(all, 95).toFixed(0) + 'ms', '| p99 كلي:', pct(all, 99).toFixed(0) + 'ms');
console.log('الوقت الكلي:', ((Date.now() - t0) / 1000).toFixed(1) + 's');
server.close();
process.exit(0);
