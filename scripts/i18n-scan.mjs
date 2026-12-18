// i18n check: every key exists in both languages, and the translated screens really switch.
// usage: BASE_URL=http://127.0.0.1:3100 node scripts/i18n-scan.mjs
import en from '../src/i18n/en.js';
import ar from '../src/i18n/ar.js';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const enKeys = Object.keys(en).sort();
const arKeys = Object.keys(ar).sort();
const missingInAr = enKeys.filter((k) => !arKeys.includes(k));
const missingInEn = arKeys.filter((k) => !enKeys.includes(k));
const emptyValues = enKeys.filter((k) => !String(en[k]).trim() || !String(ar[k] || '').trim());
const sameValue = enKeys.filter((k) => en[k] === ar[k] && /[A-Za-z]/.test(en[k]) && !['common.english', 'common.arabic', 'login.note_ar', 'app.name'].includes(k));

let failures = 0;
const fail = (msg) => { failures += 1; console.log('FAIL', msg); };

if (missingInAr.length) fail(`keys missing in Arabic: ${missingInAr.join(', ')}`);
if (missingInEn.length) fail(`keys missing in English: ${missingInEn.join(', ')}`);
if (emptyValues.length) fail(`empty translations: ${emptyValues.join(', ')}`);
if (sameValue.length) fail(`Arabic identical to English (probably untranslated): ${sameValue.join(', ')}`);
console.log(`keys: ${enKeys.length} English / ${arKeys.length} Arabic`);

class Client {
  constructor() { this.cookies = new Map(); this.csrf = ''; }
  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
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

const accounts = [
  ['admin@demo.local', 'Pilot@12345', '/admin'],
  ['approvals@demo.local', 'Pilot@12345', '/approvals'],
  ['claims@demo.local', 'Pilot@12345', '/claims'],
  ['member@demo.local', 'Pilot@12345', '/member'],
  ['hospital@demo.local', 'Provider@2026', '/portal'],
  ['doctor.ortho@demo.local', 'Provider@2026', '/portal'],
  ['pharmacy@demo.local', 'Provider@2026', '/portal'],
  ['policy@demo.local', 'Pilot@12345', '/policy'],
];

for (const [email, password, home] of accounts) {
  const c = new Client();
  await c.get('/login');
  const login = await c.post('/login', { email, password, next: '' });
  if (![302, 303].includes(login.status)) { fail(`${email}: cannot sign in (${login.status})`); continue; }

  const english = await c.get(home);
  const enHtml = english.text;
  if (enHtml.includes('dir="rtl"')) fail(`${email}: English page is RTL`);

  const switched = await c.post('/settings/locale', { locale: 'ar', next: home });
  if (![302, 303].includes(switched.status)) fail(`${email}: the language switch failed (${switched.status})`);
  const arabic = await c.get(home);
  const arHtml = arabic.text;
  if (!arHtml.includes('dir="rtl"')) fail(`${email}: the Arabic page is not RTL`);
  if (!arHtml.includes('lang="ar"')) fail(`${email}: the Arabic page does not declare lang=ar`);
  const arabicChars = (arHtml.match(/[\u0600-\u06FF]/g) || []).length;
  if (arabicChars < 20) fail(`${email}: the Arabic page has almost no Arabic text (${arabicChars} chars)`);
  if (arHtml === enHtml) fail(`${email}: the page did not change when the language changed`);

  // back to English for the next run
  await c.post('/settings/locale', { locale: 'en', next: home });
  console.log(`PASS ${email}: ${home} switches EN ⇄ AR (${arabicChars} Arabic chars)`);
}

// the login page itself follows the chosen language only when signed in; signed out it is English
const anon = new Client();
const loginPage = await anon.get('/login');
if (!loginPage.text.includes('dir="ltr"')) fail('the signed-out login page should be LTR');

console.log(failures ? `FAILED: ${failures} problem(s)` : 'CLEAN: translations complete and the switch works on every account');
process.exit(failures ? 1 : 0);
