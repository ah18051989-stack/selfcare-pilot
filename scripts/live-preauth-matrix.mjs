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

const email = process.env.WHO === 'approvals' ? 'approvals@demo.local' : 'admin@demo.local';
const pass = 'Pilot@12345';
const c = new C();
await c.raw('POST', '/login', { email, password: pass, next: '' });
const page = await c.get('/preauth');
const members = (page.text.match(/<select name="member_id"[\s\S]*?<\/select>/) || [''])[0];
const memberIds = [...members.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
const services = (page.text.match(/<select name="service_ids"[\s\S]*?<\/select>/) || [''])[0];
const svcIds = [...services.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
const providers = (page.text.match(/<select name="provider_id"[\s\S]*?<\/select>/) || [''])[0];
const provIds = [...providers.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
console.log('as', email, 'members', memberIds.slice(0, 3), 'services', svcIds.slice(0, 4), 'providers', provIds.slice(0, 3));

const today = new Date().toISOString().slice(0, 10);
const plus = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);

const cases = [
  ['standard + provider + cap', { member_id: memberIds[0], provider_id: provIds[0], kind: 'standard', valid_from: today, valid_to: plus(30), quantity_limit: '2', amount_cap: '3000', service_ids: svcIds[0], reason: 'Hypertension follow-up for two visits' }],
  ['standard no provider no cap', { member_id: memberIds[0], kind: 'standard', valid_from: today, valid_to: plus(30), quantity_limit: '1', service_ids: svcIds[0], reason: 'Physiotherapy programme for the knee' }],
  ['chronic with monthly', { member_id: memberIds[0], kind: 'chronic', valid_from: today, valid_to: plus(90), monthly_count: '1', amount_cap: '5000', service_ids: svcIds[0], reason: 'Chronic hypertension monthly prescription' }],
  ['with diagnosis code', { member_id: memberIds[0], kind: 'standard', valid_from: today, valid_to: plus(30), quantity_limit: '1', diagnosis_code: 'M54.5', service_ids: svcIds[0], reason: 'Low back pain physiotherapy sessions' }],
  ['multiple services', { member_id: memberIds[0], kind: 'standard', valid_from: today, valid_to: plus(60), quantity_limit: '3', service_ids: svcIds.slice(0, 3).join(','), reason: 'Combined diagnostic workup for the member' }],
  ['bad cap text', { member_id: memberIds[0], kind: 'standard', valid_from: today, valid_to: plus(30), quantity_limit: '1', amount_cap: 'abc', service_ids: svcIds[0], reason: 'Testing a non numeric cap value' }],
];

for (const [label, fields] of cases) {
  const form = new URLSearchParams();
  form.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') form.append(k, v);
  const res = await c.raw('POST', '/preauth', Object.fromEntries(form));
  const flag = res.status >= 500 ? ' <<< 500' : '';
  console.log(`${res.status}${flag}  ${label} -> ${res.location}`);
  if (res.status >= 500) {
    const t = res.text.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300);
    console.log('    body:', t);
  }
}
