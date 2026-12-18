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

const ids = (text, re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))];
const out = [];

async function sweep(email, password, listPath, patterns) {
  const c = new C();
  await c.raw('POST', '/login', { email, password, next: '' });
  const list = await c.get(listPath);
  out.push(`${email} ${listPath} = ${list.status}`);
  for (const [label, re] of patterns) {
    const found = ids(list.text, re).slice(0, 3);
    for (const id of found) {
      const path = label.replace(':id', id);
      const res = await c.get(path);
      out.push(`  ${path} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
      if (res.status >= 500) out.push('   body: ' + res.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160));
    }
  }
  return c;
}

const member = await sweep('member@demo.local', 'Pilot@12345', '/member/requests', [
  ['/member/requests/:id', /\/member\/requests\/(\d+)/g],
]);
const memberClaims = await member.get('/member/claims');
out.push(`member /member/claims = ${memberClaims.status}`);
const memberDisp = await member.get('/member/dispenses');
out.push(`member /member/dispenses = ${memberDisp.status}`);
for (const id of ids(memberDisp.text, /\/dispense\/(\d+)/g).slice(0, 2)) {
  const res = await member.get(`/dispense/${id}`);
  out.push(`  /dispense/${id} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
}
const newReq = await member.get('/member/requests/new');
out.push(`member /member/requests/new = ${newReq.status}`);

await sweep('approvals@demo.local', 'Pilot@12345', '/approvals?tab=all', [
  ['/approvals/:id', /\/approvals\/(\d+)/g],
]);
const pre = new C();
await pre.raw('POST', '/login', { email: 'approvals@demo.local', password: 'Pilot@12345', next: '' });
const preList = await pre.get('/preauth');
out.push(`approvals /preauth = ${preList.status}`);
for (const id of ids(preList.text, /\/preauth\/(\d+)/g).slice(0, 2)) {
  const res = await pre.get(`/preauth/${id}`);
  out.push(`  /preauth/${id} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
}

await sweep('claims@demo.local', 'Pilot@12345', '/claims?tab=all', [
  ['/claims/:id', /\/claims\/(\d+)/g],
]);
const pay = new C();
await pay.raw('POST', '/login', { email: 'claims@demo.local', password: 'Pilot@12345', next: '' });
const payList = await pay.get('/payments');
out.push(`claims /payments = ${payList.status}`);
for (const id of ids(payList.text, /\/payments\/(\d+)/g).slice(0, 2)) {
  const res = await pay.get(`/payments/${id}`);
  out.push(`  /payments/${id} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
}

const hosp = new C();
await hosp.raw('POST', '/login', { email: 'hospital@demo.local', password: 'Provider@2026', next: '' });
const visits = await hosp.get('/visits');
out.push(`hospital /visits = ${visits.status}`);
for (const id of ids(visits.text, /\/visits\/(\d+)/g).slice(0, 3)) {
  const res = await hosp.get(`/visits/${id}`);
  out.push(`  /visits/${id} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
}
const portalReq = await hosp.get('/portal/requests?tab=all');
out.push(`hospital /portal/requests = ${portalReq.status}`);
for (const id of ids(portalReq.text, /\/portal\/requests\/(\d+)/g).slice(0, 2)) {
  const res = await hosp.get(`/portal/requests/${id}`);
  out.push(`  /portal/requests/${id} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
}
const portalClaim = await hosp.get('/portal/claims?tab=all');
out.push(`hospital /portal/claims = ${portalClaim.status}`);
for (const id of ids(portalClaim.text, /\/portal\/claims\/(\d+)/g).slice(0, 2)) {
  const res = await hosp.get(`/portal/claims/${id}`);
  out.push(`  /portal/claims/${id} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
}

const admin = new C();
await admin.raw('POST', '/login', { email: 'admin@demo.local', password: 'Pilot@12345', next: '' });
for (const p of ['/admin/providers', '/admin/prices', '/admin/services', '/admin/audit', '/admin/assistant-log', '/catalog', '/drugs', '/preauth']) {
  const res = await admin.get(p);
  out.push(`admin ${p} = ${res.status}${res.status >= 500 ? ' <<< ERROR' : ''}`);
}
console.log(out.join('\n'));
