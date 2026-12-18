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
const d = new C();
await d.raw('POST', '/login', { email: 'doctor.ortho@demo.local', password: 'Provider@2026', next: '' });
const form = await d.get('/visits/new');
const opts = [...form.text.matchAll(/<option value="(\d+)">\s*([^<]{0,60})/g)].map((m) => `${m[1]}:${m[2].trim().slice(0, 30)}`);
console.log('form options sample:', opts.slice(0, 8));
const res = await d.post('/visits', {
  member_id: '4', visit_date: new Date().toISOString().slice(0, 10),
  complaint: 'Test complaint for the live check', diagnosis: 'Knee pain', diagnosis_code: 'M25.5',
  plan: 'Test plan', service_ids: ['1'],
});
console.log('status', res.status, 'loc', res.location);
console.log(res.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 400));
