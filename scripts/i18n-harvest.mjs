// حصّاد نصوص: بيجمع كل نص إنجليزي ظاهر في كل الصفحات لكل الحسابات، ويقارنه بقاموس en.js
// التشغيل: BASE_URL=http://127.0.0.1:3100 node scripts/i18n-harvest.mjs > /tmp/i18n-inventory.json
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const MAX_PAGES = Number(process.env.MAX_PAGES || 140);
const fs = await import('node:fs');
const en = (await import('../src/i18n/en.js')).default;
const known = new Set(Object.values(en).map((v) => String(v)));

const ACCOUNTS = [
  ['admin@demo.local', 'Pilot@12345'],
  ['approvals@demo.local', 'Pilot@12345'],
  ['claims@demo.local', 'Pilot@12345'],
  ['member@demo.local', 'Pilot@12345'],
  ['policy@demo.local', 'Pilot@12345'],
  ['hospital@demo.local', 'Provider@2026'],
  ['doctor.ortho@demo.local', 'Provider@2026'],
  ['pharmacy@demo.local', 'Provider@2026'],
];

class Client {
  constructor() { this.cookies = new Map(); this.csrf = ''; }
  async raw(method, path, { form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
      if (v) this.cookies.set(k, v); else this.cookies.delete(k);
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') || '' };
  }
  get(path) { return this.raw('GET', path); }
  async login(email, password) {
    const r = await this.raw('POST', '/login', { form: { email, password, next: '' } });
    return [302, 303].includes(r.status);
  }
}

const links = (html) => {
  const out = new Set();
  for (const m of html.matchAll(/href="([^"#]+)"/g)) {
    const href = m[1];
    if (!href.startsWith('/') || href.startsWith('//')) continue;
    if (href.startsWith('/static')) continue;
    out.add(href.split('?')[0]);
  }
  return [...out];
};

// نص ظاهر: نشيل السكربتات والستايل والـ attributes، ونسيب النص بين الوسوم
const textNodes = (html) => html
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<option[^>]*>([\s\S]*?)<\/option>/gi, ' $1 ')
  .replace(/<(input|textarea|select)[^>]*>/gi, ' ')
  .replace(/<[^>]+>/g, '\n')
  .split('\n')
  .map((s) => s.replace(/\s+/g, ' ').trim())
  .filter(Boolean);

const attrs = (html) => [...html.matchAll(/(?:placeholder|title|aria-label)="([^"]+)"/g)].map((m) => m[1]);

const dataLike = (s) => /^[\d\s.,:/%()+-]+$/.test(s) || /^[A-Z0-9-]{4,}$/.test(s) || s.includes('@');

const counts = new Map();
const pages = new Map();
const seenPages = new Set();
let role;

for (const [email, password] of ACCOUNTS) {
  const c = new Client();
  const ok = await c.login(email, password);
  if (!ok) { console.error('login failed', email); continue; }
  role = email;
  const queue = ['/', '/notifications'];
  while (queue.length && seenPages.size < MAX_PAGES) {
    const path = queue.shift();
    if (seenPages.has(role + path)) continue;
    seenPages.add(role + path);
    const r = await c.get(path);
    if (r.status !== 200) continue;
    for (const s of [...textNodes(r.text), ...attrs(r.text)]) {
      if (dataLike(s)) continue;
      if (!/[A-Za-z]{2}/.test(s)) continue;
      if (s.length > 160) continue;
      counts.set(s, (counts.get(s) || 0) + 1);
      if (!pages.has(s)) pages.set(s, new Set());
      pages.get(s).add(path);
    }
    for (const l of links(r.text)) if (!seenPages.has(role + l)) queue.push(l);
  }
}

const all = [...counts.entries()].sort((a, b) => b[1] - a[1]);
const missing = all.filter(([s]) => !known.has(s));
const out = {
  pages: seenPages.size,
  strings: all.length,
  known: all.length - missing.length,
  missing: missing.length,
  items: missing.map(([s, n]) => ({ s, n, on: [...(pages.get(s) || [])].slice(0, 3) })),
};
process.stdout.write(JSON.stringify(out, null, 1));
