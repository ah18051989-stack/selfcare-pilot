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
  async login(email, password) { await this.get('/login'); return this.post('/login', { email, password, next: '' }); }
}

const out = {};
const member = new C();
await member.login('member@demo.local', 'Pilot@12345');

// the service catalogue on the live database
const catalog = await member.get('/catalog');
const ids = [...catalog.text.matchAll(/service_id=(\d+)/g)].map((m) => m[1]);
const hasImmuno = catalog.text.includes('Immunology therapy session');
const hasObgyn = catalog.text.includes('OB/GYN ultrasound');
out.catalog = { immuno: hasImmuno, obgyn: hasObgyn, services: new Set(ids).size };

const requestPage = await member.get('/member/requests/new');
const svcOptions = [...requestPage.text.matchAll(/<option value="(\d+)"[^>]*>\s*([^<]+)/g)].map((m) => [m[1], m[2].trim()]);
out.serviceOptions = svcOptions.length;

const pick = (needle) => svcOptions.find(([, label]) => label.toLowerCase().includes(needle));
const immuno = pick('immunology');
const obgyn = pick('ob/gyn');
out.picked = { immuno: immuno || null, obgyn: obgyn || null };

const provOptions = [...requestPage.text.matchAll(/<option value="(\d+)"[^>]*>\s*([^<]+)/g)].map((m) => [m[1], m[2].trim()]);
const hospital = provOptions.find(([, label]) => label.toLowerCase().includes('hospital'));

if (immuno && hospital) {
  const before = await member.get('/member/requests');
  const beforeCount = (before.text.match(/REQ-2026-\d+/g) || []).length;
  const res = await member.post('/member/requests', {
    service_id: immuno[0], provider_id: hospital[0],
    medical_recommendation: 'Immunology therapy requested for the policy demo check', estimated_amount: '2500',
  });
  out.immunoRequest = { status: res.status, location: res.location };
  const after = await member.get('/member/requests');
  const reasons = [...after.text.matchAll(/waiting for a policy exception/gi)].length;
  out.exceptionWaitingShown = reasons > 0;
  const newest = (after.text.match(/REQ-2026-\d+/g) || [])[0];
  out.newestRequest = newest;
}

if (obgyn && hospital) {
  const res = await member.post('/member/requests', {
    service_id: obgyn[0], provider_id: hospital[0],
    medical_recommendation: 'Pelvic ultrasound requested from the demo male account', estimated_amount: '600',
  });
  out.obgynRequest = {
    status: res.status,
    womenOnlyMessage: /women-only/i.test(res.text),
  };
}

const owner = new C();
await owner.login('policy@demo.local', 'Pilot@12345');
const inbox = await owner.get('/policy/exceptions?status=pending');
out.ownerInbox = { status: inbox.status, pending: (inbox.text.match(/pending/g) || []).length };
const exId = (inbox.text.match(/\/policy\/exceptions\/(\d+)\/decide/) || [])[1];
out.exceptionId = exId || null;
if (exId) {
  const dashBefore = await owner.get('/policy');
  const usedBefore = (dashBefore.text.match(/([\d,]+\.\d\d) used of/) || [])[1];
  const decided = await owner.post(`/policy/exceptions/${exId}/decide`, { action: 'approve' });
  out.decision = { status: decided.status, location: decided.location };
  const dashAfter = await owner.get('/policy');
  out.pool = { before: usedBefore, after: (dashAfter.text.match(/([\d,]+\.\d\d) used of/) || [])[1] };
}
console.log(JSON.stringify(out, null, 2));
