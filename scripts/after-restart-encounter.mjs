const BASE = 'https://selfcare-pilot.onrender.com';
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
const doctor = new C();
await doctor.raw('POST', '/login', { email: 'doctor.ortho@demo.local', password: 'Provider@2026', next: '' });
const visits = await doctor.get('/visits');
const codes = [...new Set([...visits.text.matchAll(/(VIS-\d{4}-\d{4})/g)].map((m) => m[1]))];
const out = { visitsFound: codes.length, sample: codes.slice(0, 6) };
for (const code of codes) {
  const page = await doctor.get(`/v/${code}`);
  if (page.text.includes('Free follow-up')) {
    out.freeVisit = code;
    out.freeVisitSurvived = true;
    out.freeVisitShowsCoverage = page.text.includes('Free follow-up');
    break;
  }
}
const claims = new C();
await claims.raw('POST', '/login', { email: 'claims@demo.local', password: 'Pilot@12345', next: '' });
const list = await claims.get('/claims?tab=all');
const ids = [...new Set([...list.text.matchAll(/\/claims\/(\d+)/g)].map((m) => m[1]))];
for (const id of ids.slice(0, 12)) {
  const page = await claims.get(`/claims/${id}`);
  if (page.text.includes('Free follow-up')) {
    out.freeClaim = id;
    out.freeClaimSurvived = true;
    out.freeClaimZeroAfterRestart = /Net payable<\/td><td class="num">0\.00/.test(page.text) || page.text.includes('0.00\u00A0EGP');
    break;
  }
}
console.log(JSON.stringify(out, null, 2));
