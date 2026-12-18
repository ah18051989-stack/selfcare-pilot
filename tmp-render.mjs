import { openDb, migrate, q } from './src/db/index.js';
import { seed } from './src/db/seed.js';
import { createApp } from './src/app.js';
import { loadConfig } from './src/config.js';
import { getIcd10, loadIcd10 } from './src/db/icd10.js';

const db = openDb(':memory:');
migrate(db);
await seed(db, { password: 'Pilot@12345', providerPassword: 'Provider@2026' });
if (!getIcd10(db, 'I10')) loadIcd10(db);
const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
const app = createApp({ db, config });
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const cookies = new Map();
let csrf = '';
const call = async (path, { method = 'GET', form } = {}) => {
  const headers = {};
  if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  let body;
  if (form) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (Array.isArray(v)) v.forEach((x) => params.append(k, String(x))); else params.append(k, String(v));
    }
    body = params.toString();
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
  for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
    const [kv] = c.split(';'); const i = kv.indexOf('=');
    cookies.set(kv.slice(0, i), kv.slice(i + 1));
  }
  const text = await res.text();
  const m = text.match(/name="_csrf" value="([^"]+)"/);
  if (m) csrf = m[1];
  return { status: res.status, text };
};
await call('/login');
await call('/login', { method: 'POST', form: { _csrf: csrf, email: 'doctor.ortho@demo.local', password: 'Provider@2026' } });
await call('/visits/new');
const member = q.get(db, "SELECT * FROM users WHERE email = 'member@demo.local'");
const made = await call('/visits', { method: 'POST', form: {
  _csrf: csrf, member_id: String(member.id), visit_date: new Date().toISOString().slice(0, 10),
  complaint: 'ألم أسفل الظهر', diagnosis: 'التهاب فقرات قطني', diagnosis_code: ['M54.5', 'I10'], plan: 'علاج طبيعي',
} });
console.log('create', made.status);
const visit = q.get(db, 'SELECT * FROM visits ORDER BY id DESC LIMIT 1');
const page = await call(`/visits/${visit.id}/print`);
console.log('print', page.status);
const start = page.text.indexOf("<dl class=\"print-grid\">");
console.log(page.text.slice(start - 60, start + 1700));
await new Promise((r) => server.close(r));
