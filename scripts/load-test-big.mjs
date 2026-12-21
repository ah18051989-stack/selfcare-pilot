// اختبار حمل بحجم كبير على قاعدة منفصلة (مش قاعدة العرض):
// 50,000 مشترك / 5,000 مقدم / 5,000,000 مطالبة.
// المرحلة 1: LT_PHASE=build  → يبني قاعدة الملف ويقدر يكمل لو الوقت خلص.
// المرحلة 2: LT_PHASE=run    → 100 مستخدم متزامن ويقيس p50/p95/p99 لكل شاشة.
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';

const DBFILE = process.env.LT_DB || '/tmp/lt5m.db';
const PHASE = process.env.LT_PHASE || 'build';
const MEMBERS = Number(process.env.LT_MEMBERS || 50000);
const PROVIDERS = Number(process.env.LT_PROVIDERS || 5000);
const CLAIMS = Number(process.env.LT_CLAIMS || 5000000);

const db = openDb(DBFILE);
db.exec('PRAGMA cache_size = -65536;'); // 64 ميجا كاش بس (الجهاز 1 جيجا)
db.exec('PRAGMA synchronous = OFF;'); // بيانات صناعية للاختبار بس
const t0 = Date.now();

if (PHASE === 'build') {
  migrate(db);
  const seeded = Number(q.get(db, "SELECT COUNT(*) AS c FROM users WHERE email = 'admin@demo.local'")?.c || 0);
  if (!seeded) { await seed(db, { quiet: true }); console.log('seed ok'); }
  const policyId = q.get(db, 'SELECT id FROM policies ORDER BY id LIMIT 1').id;
  const programId = q.get(db, 'SELECT id FROM policy_programs ORDER BY id LIMIT 1')?.id ?? null;
  const hash = q.get(db, 'SELECT password_hash FROM users WHERE email = ?', 'admin@demo.local').password_hash;

  const haveMembers = Number(q.get(db, "SELECT COUNT(*) AS c FROM users WHERE email LIKE 'm%@load.test'")?.c || 0);
  if (haveMembers < MEMBERS) {
    const ins = db.prepare(`INSERT INTO users (email, password_hash, full_name, role, employee_no, policy_id, program_id, locale, active)
      VALUES (?,?,?,?,?,?,?, 'ar', 1)`);
    db.exec('BEGIN');
    for (let i = haveMembers; i < MEMBERS; i += 1) ins.run(`m${i}@load.test`, hash, `مشترك ${i}`, 'member', `EMP${100000 + i}`, policyId, programId);
    db.exec('COMMIT');
    console.log('members ok', MEMBERS, ((Date.now() - t0) / 1000).toFixed(1) + 's');
  }
  const haveProv = Number(q.get(db, "SELECT COUNT(*) AS c FROM providers WHERE name LIKE 'مقدم %'")?.c || 0);
  if (haveProv < PROVIDERS) {
    const ins = db.prepare('INSERT INTO providers (name, type, city, tier, active) VALUES (?,?,?,?,1)');
    const types = ['hospital', 'clinic', 'lab', 'pharmacy', 'scan', 'doctor'];
    db.exec('BEGIN');
    for (let i = haveProv; i < PROVIDERS; i += 1) ins.run(`مقدم ${i}`, types[i % 6], 'Cairo', i % 3 === 0 ? 'premium' : (i % 3 === 1 ? 'gold' : 'silver'));
    db.exec('COMMIT');
    console.log('providers ok', PROVIDERS, ((Date.now() - t0) / 1000).toFixed(1) + 's');
  }

  const serviceIds = q.all(db, 'SELECT id FROM services WHERE active = 1').map((r) => r.id);
  const firstMember = q.get(db, "SELECT min(id) AS m FROM users WHERE role = 'member'").m;
  const firstProv = q.get(db, 'SELECT min(id) AS m FROM providers').m;
  const done = Number(q.get(db, 'SELECT COUNT(*) AS c FROM claims')?.c || 0);
  console.log('claims موجودة:', done, 'من', CLAIMS, '— نكمل من هنا');
  const insReq = db.prepare(`INSERT INTO approval_requests (request_no, member_id, service_id, provider_id, medical_recommendation, estimated_amount_piasters, status)
    VALUES (?,?,?,?,?,?, 'approved')`);
  const insClaim = db.prepare(`INSERT INTO claims (claim_no, approval_request_id, member_id, provider_id, service_id, status, invoice_no, invoice_amount_piasters, unit_price_piasters, billable_piasters, admin_fee_piasters, patient_share_piasters, net_payable_piasters, paid_piasters)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const st = ['calculated', 'partially_paid', 'paid', 'received'];
  const CHUNK = 20000;
  for (let start = done; start < CLAIMS; start += CHUNK) {
    const end = Math.min(CLAIMS, start + CHUNK);
    db.exec('BEGIN');
    for (let i = start; i < end; i += 1) {
      const memberId = firstMember + (i % MEMBERS);
      const provId = firstProv + (i % PROVIDERS);
      const svc = serviceIds[i % serviceIds.length];
      const reqId = Number(insReq.run(`LTR-${i}`, memberId, svc, provId, 'حمل', 50000).lastInsertRowid);
      const s = st[i % 4];
      insClaim.run(`LTC-${i}`, reqId, memberId, provId, svc, s, `INV-${i}`, 60000, 50000, 50000, 2000, 10000, 48000, s === 'paid' ? 48000 : 0);
    }
    db.exec('COMMIT');
    if (end % 500000 === 0 || end === CLAIMS) console.log('  claims', end, ((Date.now() - t0) / 1000).toFixed(1) + 's');
  }
  console.log('build done', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  process.exit(0);
}

// ===== مرحلة التشغيل =====
const CONCURRENCY = Number(process.env.LT_CONCURRENCY || 100);
const SECONDS = Number(process.env.LT_SECONDS || 20);
const counts = q.get(db, `SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM providers) AS providers,
                                (SELECT COUNT(*) FROM claims) AS claims, (SELECT COUNT(*) FROM approval_requests) AS requests`);
console.log('حجم القاعدة:', JSON.stringify(counts));

const slowSql = [];
const oa = q.all, og = q.get;
q.all = (...a) => { const t = Date.now(); const r = oa(...a); const d = Date.now() - t; if (d > 200) slowSql.push([d, String(a[1]).replace(/\s+/g, ' ').slice(0, 100)]); return r; };
q.get = (...a) => { const t = Date.now(); const r = og(...a); const d = Date.now() - t; if (d > 200) slowSql.push([d, String(a[1]).replace(/\s+/g, ' ').slice(0, 100)]); return r; };

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config.js');
const app = createApp({ db, config: loadConfig({ dbPath: DBFILE }) });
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
const jars = new Map();
for (const [, email, pass] of SCREENS) if (!jars.has(email)) jars.set(email, await login(email, pass));
console.log('logins ok');

// قياس أول طلب لكل شاشة (بارد) قبل الحمل
console.log('\n== أول طلب (بارد) لكل شاشة ==');
for (const [path, email] of SCREENS) {
  const t = Date.now();
  const res = await fetch(base + path, { headers: jars.get(email)(), redirect: 'manual' });
  await res.arrayBuffer();
  console.log('  ' + path.padEnd(26), res.status, (Date.now() - t) + 'ms');
}

const stats = new Map(SCREENS.map(([p]) => [p, []]));
const errors = new Map();
const stopAt = Date.now() + SECONDS * 1000;
const worker = async (idx) => {
  let i = idx;
  while (Date.now() < stopAt) {
    const [path, email] = SCREENS[i % SCREENS.length]; i += 1;
    const t = process.hrtime.bigint();
    try {
      const res = await fetch(base + path, { headers: jars.get(email)(), redirect: 'manual', signal: AbortSignal.timeout(60000) });
      await res.arrayBuffer();
      stats.get(path).push(Number(process.hrtime.bigint() - t) / 1e6);
      if (res.status !== 200) errors.set(path, (errors.get(path) || 0) + 1);
    } catch { errors.set(path, (errors.get(path) || 0) + 1); }
  }
};
await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i)));
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
console.log('\n== حمل: ' + CONCURRENCY + ' مستخدم متزامن / ' + SECONDS + ' ث ==');
console.log('screen'.padEnd(26), 'req'.padStart(6), 'err'.padStart(4), 'p50'.padStart(8), 'p95'.padStart(8), 'p99'.padStart(8), 'max'.padStart(9));
for (const [path] of SCREENS) {
  const arr = stats.get(path);
  console.log(path.padEnd(26), String(arr.length).padStart(6), String(errors.get(path) || 0).padStart(4),
    pct(arr, 50).toFixed(0).padStart(8), pct(arr, 95).toFixed(0).padStart(8), pct(arr, 99).toFixed(0).padStart(8), pct(arr, 100).toFixed(0).padStart(9));
}
const all = [...stats.values()].flat();
console.log('إجمالي الطلبات:', all.length, '| p50:', pct(all, 50).toFixed(0) + 'ms', '| p95:', pct(all, 95).toFixed(0) + 'ms', '| p99:', pct(all, 99).toFixed(0) + 'ms');
console.log('\nأبطأ استعلامات (>200ms):');
slowSql.sort((a, b) => b[0] - a[0]).slice(0, 8).forEach(([d, sql]) => console.log('  ' + d + 'ms  ' + sql));
process.exit(0);
