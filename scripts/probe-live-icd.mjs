const BASE = process.env.BASE_URL || 'https://selfcare-pilot.onrender.com';
class C {
  constructor() { this.j = new Map(); this.csrf = ''; }
  h() { return [...this.j].map(([k, v]) => `${k}=${v}`).join('; '); }
  async raw(method, path, form) {
    const headers = {}; if (this.j.size) headers.cookie = this.h();
    let body; if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const p = c.split(';')[0]; const i = p.indexOf('=');
      if (p.slice(i + 1)) this.j.set(p.slice(0, i), p.slice(i + 1)); else this.j.delete(p.slice(0, i));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') || '' };
  }
  get(p) { return this.raw('GET', p); }
  async post(p, f) { if (!this.csrf) await this.get('/'); return this.raw('POST', p, { _csrf: this.csrf, ...f }); }
}
const c = new C();
await c.post('/login', { email: 'admin@demo.local', password: 'Pilot@12345', next: '' });
const page = await c.get('/admin/icd10');
console.log('status', page.status);
console.log(page.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 600));
