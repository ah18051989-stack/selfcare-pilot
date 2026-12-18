const BASE = process.env.BASE_URL || 'https://selfcare-pilot.onrender.com';
class C {
  constructor() { this.j = new Map(); this.csrf = ''; }
  async raw(m, p, f) {
    const h = {}; if (this.j.size) h.cookie = [...this.j].map(([k, v]) => `${k}=${v}`).join('; ');
    let b; if (f) { b = new URLSearchParams(f).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
    const r = await fetch(BASE + p, { method: m, headers: h, body: b, redirect: 'manual' });
    for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) {
      const q = c.split(';')[0]; const i = q.indexOf('=');
      if (q.slice(i + 1)) this.j.set(q.slice(0, i), q.slice(i + 1)); else this.j.delete(q.slice(0, i));
    }
    const t = await r.text(); const mm = t.match(/name="_csrf" value="([^"]+)"/); if (mm) this.csrf = mm[1];
    return { status: r.status, text: t, location: r.headers.get('location') || '' };
  }
  get(p) { return this.raw('GET', p); }
  async post(p, f) { if (!this.csrf) await this.get('/'); return this.raw('POST', p, { _csrf: this.csrf, ...f }); }
}
const appr = new C();
await appr.raw('POST', '/login', { email: 'approvals@demo.local', password: 'Pilot@12345', next: '' });
const page = await appr.get('/preauth');
console.log('GET /preauth', page.status);
const members = (page.text.match(/<select name="member_id"[\s\S]*?<\/select>/) || [''])[0];
const memberId = (members.match(/<option value="(\d+)"/g) || [])[1]?.match(/\d+/)?.[0];
const services = (page.text.match(/<select name="service_ids"[\s\S]*?<\/select>/) || [''])[0];
const svcIds = [...services.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
const kinds = [...page.text.matchAll(/<option value="([a-z_]+)"/g)].map((m) => m[1]);
const today = new Date().toISOString().slice(0, 10);
const in60 = new Date(Date.now() + 60 * 864e5).toISOString().slice(0, 10);
const form = new URLSearchParams();
form.append('_csrf', appr.csrf);
form.append('member_id', memberId);
form.append('kind', 'standard');
form.append('valid_from', today);
form.append('valid_to', in60);
form.append('quantity_limit', '2');
form.append('amount_cap', '3000');
form.append('service_ids', svcIds[0]);
form.append('reason', 'Chronic hypertension — monthly prescription for two months');
const res = await appr.raw('POST', '/preauth', Object.fromEntries(form));
console.log('POST /preauth', res.status, res.location);
if (res.status >= 400) {
  const text = res.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 600);
  console.log('BODY:', text);
}
