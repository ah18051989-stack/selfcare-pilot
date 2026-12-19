// فحص عربي لصفحات مقدم الخدمة: بيفتح كل صفحة بالعربي ويطلع أي كلمة إنجليزي لسه ظاهرة.
// usage: BASE_URL=http://127.0.0.1:3100 node scripts/provider-arabic-scan.mjs
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';

// كلمات مسموحة: أكواد، عملة، أسماء أعلام/خدمات لاتينية، أرقام
const ALLOWED = new Set([
  'EGP', 'ID', 'ICD', 'CBC', 'MRI', 'LAB', 'SVC', 'VIS', 'CLM', 'BT', 'REQ', 'EMP', 'INV', 'AR', 'EN',
  'Complete', 'Blood', 'Count', 'Brain', 'Dental', 'filling', 'X-Ray', 'Ultrasound', 'Lab', 'Imaging',
  'Nile', 'Al-Nour', 'Al-Shorouk', 'Al-Shifa', 'Specialist', 'Hospital', 'Centre', 'Clinics', 'Lab',
  'Dr.', 'Ahmed', 'Samir', 'Mona', 'Ibrahim', 'Karim', 'Fouad', 'Hala', 'Samy', 'Mahmoud', 'Abdel', 'Hamid',
  'Industries', 'Pharmacy', 'Pharmacies', 'Maadi', 'branch', 'Elaraby', 'Pilot', 'Instinct',
]);

class Client {
  constructor() { this.cookies = new Map(); this.csrf = ''; }
  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie?.() || [])) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
      if (v) this.cookies.set(k, v); else this.cookies.delete(k);
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') || '' };
  }
  get(p) { return this.raw(p); }
  async post(p, form = {}) { if (!this.csrf) await this.get('/login'); return this.raw(p, { method: 'POST', form: { _csrf: this.csrf, ...form } }); }
}

const visibleText = (html) => html
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&');

const englishWords = (html) => {
  const text = visibleText(html);
  const words = text.match(/[A-Za-z][A-Za-z'.-]{2,}/g) || [];
  const bad = words.filter((w) => {
    const clean = w.replace(/[.'-]+$/, '');
    if (ALLOWED.has(clean)) return false;
    if (/^[A-Z]{2,5}-\d/.test(clean)) return false;
    if (/^(EGP|AM|PM)$/.test(clean)) return false;
    return true;
  });
  return [...new Set(bad)];
};

const accounts = [
  ['hospital@demo.local', 'Provider@2026'],
  ['doctor.ortho@demo.local', 'Provider@2026'],
  ['pharmacy@demo.local', 'Provider@2026'],
  ['dentist@demo.local', 'Provider@2026'],
];

const extra = (await (async () => {
  const db = openDb(':memory:'); migrate(db); await seed(db, { password: 'Pilot@12345' });
  const rows = q.all(db, "SELECT email FROM users WHERE role = 'provider' AND email LIKE '%@demo.local'");
  return rows.map((r) => r.email);
})());

const emails = [...new Set([...accounts.map((a) => a[0]), ...extra])];
let failures = 0;
for (const email of emails) {
  const password = email === 'pharmacy@demo.local' || email.includes('provider') ? 'Provider@2026' : 'Provider@2026';
  const c = new Client();
  await c.get('/login');
  const login = await c.post('/login', { email, password, next: '' });
  if (![302, 303].includes(login.status)) { console.log(`SKIP ${email}: cannot sign in (${login.status})`); continue; }
  await c.post('/settings/locale', { locale: 'ar', next: '/portal' });

  const pages = ['/portal', '/portal/requests', '/portal/claims', '/batches', '/perform', '/dispense', '/settlement', '/documents', '/price-list'];
  for (const page of pages) {
    const res = await c.get(page);
    if (res.status !== 200) continue;
    const bad = englishWords(res.text);
    if (bad.length) {
      failures += 1;
      console.log(`EN-LEFT ${email} ${page}: ${bad.slice(0, 12).join(', ')}`);
    }
  }
  // صفحة المطالبة المجمعة لو فيه مطالبة
  const list = await c.get('/batches');
  const m = list.text.match(/href="\/batches\/(\d+)"/);
  if (m) {
    const res = await c.get('/batches/' + m[1]);
    const bad = englishWords(res.text);
    if (bad.length) { failures += 1; console.log(`EN-LEFT ${email} /batches/${m[1]}: ${bad.slice(0, 12).join(', ')}`); }
  }
  console.log(`CHECKED ${email}`);
}

console.log(failures ? `FAILED: ${failures} page(s) with English text` : 'CLEAN: provider portal is Arabic');
process.exit(failures ? 1 : 0);
