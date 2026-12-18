// فحص حي: يمشي على كل الصفحات بكل الحسابات ويبلغ عن أي صفحة مش 200
const BASE = process.env.BASE_URL || 'https://selfcare-pilot.onrender.com';
const MAX_PAGES = Number(process.env.MAX_PAGES || 30);
const ONLY = String(process.env.ONLY || '').split(',').map((x) => x.trim()).filter(Boolean);
const ACCOUNTS = [
  ['admin@demo.local', 'Pilot@12345'],
  ['approvals@demo.local', 'Pilot@12345'],
  ['claims@demo.local', 'Pilot@12345'],
  ['member@demo.local', 'Pilot@12345'],
  ['policy@demo.local', 'Pilot@12345'],
  ['hospital@demo.local', 'Provider@2026'],
  ['pharmacy@demo.local', 'Provider@2026'],
];

class Client {
  constructor() { this.cookies = new Map(); this.csrf = ''; }
  async raw(method, path, { form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams({ ...form, _csrf: this.csrf }).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      if (i > 0) this.cookies.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') || '' };
  }
  get(p) { return this.raw('GET', p); }
  async login(email, password) {
    await this.get('/login');
    await this.raw('POST', '/login', { form: { email, password } });
    return true;
  }
}

const links = (html) => {
  const out = new Set();
  for (const m of html.matchAll(/href="([^"#?]+)"/g)) {
    const href = m[1];
    if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/static')) continue;
    out.add(href);
  }
  return [...out];
};

let problems = 0;
let pages = 0;
for (const [email, password] of ACCOUNTS.filter(([e]) => !ONLY.length || ONLY.includes(e))) {
  const c = new Client();
  await c.login(email, password);
  const home = await c.get('/');
  const queue = ['/', '/notifications', ...links(home.text)];
  const seen = new Set();
  const bad = [];
  while (queue.length && seen.size < MAX_PAGES) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    const r = await c.get(path);
    pages += 1;
    if (r.status >= 400 && !(r.status === 403 && !path.includes('admin'))) bad.push(`${path} -> ${r.status}`);
    if (r.status === 200) for (const l of links(r.text)) if (!seen.has(l)) queue.push(l);
  }
  if (bad.length) problems += bad.length;
  console.log(`${bad.length ? 'PROBLEMS' : 'OK'} ${email}: ${seen.size} pages${bad.length ? ' :: ' + bad.slice(0, 8).join(' | ') : ''}`);
}
console.log(`total pages ${pages}, problems ${problems}`);
process.exit(problems ? 1 : 0);
