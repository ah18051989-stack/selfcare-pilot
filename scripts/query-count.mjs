// قياس عدد استعلامات قاعدة البيانات لكل شاشة (N+1) على نسخة محلية بالبذور
import { q } from '../src/db/index.js';
import { openDb, migrate } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';

let counter = { all: 0, get: 0, run: 0 };
const origAll = q.all; const origGet = q.get; const origRun = q.run;
q.all = (...args) => { counter.all += 1; return origAll(...args); };
q.get = (...args) => { counter.get += 1; return origGet(...args); };
q.run = (...args) => { counter.run += 1; return origRun(...args); };

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config.js');

const db = openDb(':memory:');
migrate(db);
await seed(db, { quiet: true });
const app = createApp({ db, config: loadConfig({ dbPath: ':memory:' }) });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const cookies = new Map(); let csrf = '';
const absorb = (res) => { for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); cookies.set(p.slice(0, i), p.slice(i + 1)); } };
const req = async (path, method = 'GET', form) => {
  const headers = {};
  if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => k + '=' + v).join('; ');
  let body;
  if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
  const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
  absorb(res);
  const text = await res.text();
  const m = text.match(/name="_csrf" value="([^"]+)"/);
  if (m) csrf = m[1];
  return { status: res.status, text };
};

const screens = [
  ['/login', 'guest'],
  ['/admin', 'admin@demo.local'],
  ['/admin/users', 'admin@demo.local'],
  ['/admin/providers', 'admin@demo.local'],
  ['/programs', 'admin@demo.local'],
  ['/claims', 'claims@demo.local'],
  ['/payments', 'claims@demo.local'],
  ['/settlement', 'claims@demo.local'],
  ['/approvals', 'approvals@demo.local'],
  ['/member', 'member@demo.local'],
  ['/member/limits', 'member@demo.local'],
  ['/perform', 'hospital@demo.local'],
  ['/portal/prices', 'hospital@demo.local'],
  ['/portal/claims', 'hospital@demo.local'],
  ['/batches', 'hospital@demo.local'],
];

for (const [path, email] of screens) {
  cookies.clear(); csrf = '';
  if (email !== 'guest') {
    await req('/login');
    await req('/login', 'POST', { email, password: email.startsWith('hospital') ? 'Provider@2026' : 'Pilot@12345', _csrf: csrf });
  }
  counter = { all: 0, get: 0, run: 0 };
  const started = Date.now();
  const res = await req(path);
  const ms = Date.now() - started;
  console.log(`${path} [${email}] → ${res.status} · ${ms} ms · queries: ${counter.all + counter.get} (all ${counter.all}, get ${counter.get})`);
}
server.close();
