// فحص آلي: بيدور على أي نص عربي في HTML المولّد بعد التحويل للإنجليزي.
// الاستخدام: BASE_URL=http://127.0.0.1:3100 node scripts/ar-scan.mjs
// بيرجع بكود خروج 1 لو لقى أي حرف عربي، عشان مايتنشرش.
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const MAX_PAGES = Number(process.env.MAX_PAGES || 140);
const AR = /[\u0600-\u06FF]/;

const ACCOUNTS = [
  ['admin@demo.local', 'Pilot@12345'],
  ['approvals@demo.local', 'Pilot@12345'],
  ['claims@demo.local', 'Pilot@12345'],
  ['member@demo.local', 'Pilot@12345'],
  ['hospital@demo.local', 'Provider@2026'],
  ['doctor.ortho@demo.local', 'Provider@2026'],
  ['pharmacy@demo.local', 'Provider@2026'],
];

class Client {
  constructor(name) { this.name = name; this.cookies = new Map(); this.csrf = ''; }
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

const links = (html, base) => {
  const out = new Set();
  for (const m of html.matchAll(/href="([^"#]+)"/g)) {
    const href = m[1];
    if (!href.startsWith('/') || href.startsWith('//')) continue;
    if (href.startsWith('/static')) continue;
    out.add(href.split('?')[0]);
  }
  return [...out];
};

const arabicSamples = (html) => {
  const text = html
    // elements explicitly marked as Arabic (lang="ar") are allowed by design
    .replace(/<([a-z0-9]+)[^>]*lang="ar"[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  const hits = [];
  for (const line of text.split('\n')) {
    const t = line.replace(/\s+/g, ' ').trim();
    if (t && AR.test(t)) hits.push(t.slice(0, 120));
  }
  return hits;
};

let failures = 0;
for (const [email, password] of ACCOUNTS) {
  const c = new Client(email);
  const ok = await c.login(email, password);
  if (!ok) { console.log(`FAIL login ${email}`); failures += 1; continue; }
  const seen = new Set();
  const queue = ['/', '/notifications'];
  let pages = 0;
  const bad = [];
  while (queue.length && pages < MAX_PAGES) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    const r = await c.get(path);
    pages += 1;
    if (r.status === 200) {
      const hits = arabicSamples(r.text);
      if (hits.length) bad.push({ path, hits: hits.slice(0, 4) });
      for (const l of links(r.text, BASE)) if (!seen.has(l) && seen.size + queue.length < MAX_PAGES) queue.push(l);
    }
  }
  console.log(`${bad.length ? 'FAIL' : 'PASS'} ${email}: ${pages} pages, ${bad.length} with Arabic`);
  for (const b of bad) { failures += 1; console.log(`   ${b.path} :: ${b.hits.join(' | ')}`); }
}
console.log(failures === 0 ? 'CLEAN: no Arabic text found in generated pages' : `ARABIC FOUND on ${failures} page(s)`);
process.exit(failures === 0 ? 0 : 1);
