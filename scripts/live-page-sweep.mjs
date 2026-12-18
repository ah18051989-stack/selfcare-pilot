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

const accounts = [
  ['admin@demo.local', 'Pilot@12345', ['/admin', '/admin/users', '/approvals', '/claims', '/visits', '/reports/diagnoses', '/admin/icd10', '/documents', '/notifications', '/assistant']],
  ['approvals@demo.local', 'Pilot@12345', ['/approvals', '/preauth', '/visits', '/documents', '/notifications', '/assistant']],
  ['claims@demo.local', 'Pilot@12345', ['/claims', '/payments', '/documents', '/notifications', '/assistant']],
  ['member@demo.local', 'Pilot@12345', ['/member', '/member/requests', '/member/claims', '/member/dispenses', '/documents', '/notifications', '/assistant', '/visits']],
  ['hospital@demo.local', 'Provider@2026', ['/portal', '/portal/requests', '/portal/claims', '/portal/payments', '/portal/prices', '/visits', '/visits/new', '/dispense', '/documents', '/notifications']],
  ['doctor.ortho@demo.local', 'Provider@2026', ['/portal', '/visits', '/visits/new', '/documents', '/assistant']],
  ['pharmacy@demo.local', 'Provider@2026', ['/portal', '/dispense', '/dispense/new', '/drugs', '/documents']],
];

const out = [];
for (const [email, password, paths] of accounts) {
  const c = new C();
  const login = await c.raw('POST', '/login', { email, password, next: '' });
  out.push(`${email} login=${login.status} -> ${login.location}`);
  for (const p of paths) {
    const res = await c.get(p);
    const flag = res.status >= 500 ? ' <<< ERROR' : '';
    out.push(`  ${p} = ${res.status}${flag}`);
  }
}
console.log(out.join('\n'));
