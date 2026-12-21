// عميلة اختبار الحمل: عملية منفصلة تمامًا عن السيرفر (بتتكلم HTTP بس)
const BASE = process.env.LT_URL || 'http://127.0.0.1:3999';
const LEVELS = (process.env.LT_LEVELS || '10,25,50,100').split(',').map(Number);
const LEVEL_SECONDS = Number(process.env.LT_LEVEL_SECONDS || 12);
const BUDGET_MS = Number(process.env.LT_BUDGET_MS || 2000);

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

const login = async (email, password) => {
  const jar = new Map(); let csrf = '';
  const absorb = (res) => { for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); } };
  const hdr = () => ({ cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') });
  let res = await fetch(BASE + '/login', { headers: hdr(), redirect: 'manual' }); absorb(res);
  const html = await res.text();
  csrf = (html.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
  res = await fetch(BASE + '/login', { method: 'POST', headers: { ...hdr(), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, email, password }).toString(), redirect: 'manual' });
  absorb(res);
  return hdr;
};
const jars = new Map();
for (const [, email, pass] of SCREENS) if (!jars.has(email)) jars.set(email, await login(email, pass));

const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

const runLevel = async (concurrency, seconds, screens) => {
  const stats = new Map(screens.map(([p]) => [p, []]));
  const errors = new Map();
  let longest = 0; let longestPath = '';
  const stopAt = Date.now() + seconds * 1000;
  const worker = async (idx) => {
    let i = idx;
    while (Date.now() < stopAt) {
      const [path, email] = screens[i % screens.length]; i += 1;
      const t = process.hrtime.bigint();
      try {
        const res = await fetch(BASE + path, { headers: jars.get(email)(), redirect: 'manual', signal: AbortSignal.timeout(60000) });
        await res.arrayBuffer();
        const ms = Number(process.hrtime.bigint() - t) / 1e6;
        stats.get(path).push(ms);
        if (ms > longest) { longest = ms; longestPath = path; }
        if (res.status !== 200) errors.set(path, (errors.get(path) || 0) + 1);
      } catch { errors.set(path, (errors.get(path) || 0) + 1); }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
  const all = [...stats.values()].flat();
  const errTotal = [...errors.values()].reduce((a, b) => a + b, 0);
  return { stats, all, errTotal, longest, longestPath, p50: pct(all, 50), p95: pct(all, 95), p99: pct(all, 99) };
};

// ١) تدرّج: أقصى عدد مستخدمين متزامنين قبل ما p95 يعدي الميزانية
console.log('== تدرّج المستخدمين المتزامنين (p95 لازم يفضل تحت ' + BUDGET_MS + 'ms) ==');
let maxOk = 0;
for (const level of LEVELS) {
  const r = await runLevel(level, LEVEL_SECONDS, SCREENS);
  console.log(`  ${String(level).padStart(4)} متزامن → طلبات ${r.all.length} | p50 ${r.p50.toFixed(0)}ms | p95 ${r.p95.toFixed(0)}ms | p99 ${r.p99.toFixed(0)}ms | أخطاء ${r.errTotal} | أطول ${r.longest.toFixed(0)}ms (${r.longestPath})`);
  if (r.p95 <= BUDGET_MS) maxOk = level; else break;
}
console.log('أقصى تزامن تحت الميزانية:', maxOk);

// ٢) أهم 10 شاشات على مستوى التزامن الآمن (أو 10 لو مفيش مستوى ناجح)
const level = maxOk || 10;
const r = await runLevel(level, Number(process.env.LT_DETAIL_SECONDS || 20), SCREENS);
console.log('\n== أهم الشاشات على ' + level + ' مستخدم متزامن ==');
console.log('screen'.padEnd(26), 'req'.padStart(6), 'p50'.padStart(8), 'p95'.padStart(8), 'p99'.padStart(8), 'max'.padStart(9));
for (const [path] of SCREENS) {
  const arr = r.stats.get(path) || [];
  console.log(path.padEnd(26), String(arr.length).padStart(6), pct(arr, 50).toFixed(0).padStart(8), pct(arr, 95).toFixed(0).padStart(8), pct(arr, 99).toFixed(0).padStart(8), pct(arr, 100).toFixed(0).padStart(9));
}
console.log('إجمالي:', r.all.length, 'طلب | p50', r.p50.toFixed(0) + 'ms', '| p95', r.p95.toFixed(0) + 'ms', '| p99', r.p99.toFixed(0) + 'ms', '| أخطاء', r.errTotal);
console.log('أطول عملية:', r.longest.toFixed(0) + 'ms على', r.longestPath);
