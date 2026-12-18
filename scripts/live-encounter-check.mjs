// Live check for the encounter rules: automatic approval, the fixed specialty, and the 7-day free follow-up.
const BASE = process.env.BASE_URL || 'https://selfcare-pilot.onrender.com';
const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

class Client {
  constructor() { this.cookies = new Map(); this.csrf = ''; }
  async raw(method, path, form) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const p = c.split(';')[0]; const i = p.indexOf('=');
      if (p.slice(i + 1)) this.cookies.set(p.slice(0, i), p.slice(i + 1)); else this.cookies.delete(p.slice(0, i));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') || '' };
  }
  get(p) { return this.raw('GET', p); }
  async post(p, f) { if (!this.csrf) await this.get('/'); return this.raw('POST', p, { _csrf: this.csrf, ...f }); }
  async login(email, password) { return this.raw('POST', '/login', { email, password, next: '' }); }
}

const dayIso = (offset) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const out = {};
const doctor = new Client();
await doctor.login('doctor.ortho@demo.local', PROVIDER_PASSWORD);
const form = await doctor.get('/visits/new');
out.formStatus = form.status;
out.specialtyLocked = form.text.includes('A doctor account always runs encounters under its own specialty');
const memberOpt = form.text.match(/<option value="(\d+)"[^>]*>\s*[^<]*EMP-1001/);
const memberId = memberOpt ? memberOpt[1] : '4';
const consultOpt = form.text.match(/name="service_ids"[^>]*value="(\d+)"[\s\S]{0,200}?Specialist consultation/);
const consultId = consultOpt ? consultOpt[1] : null;
out.consultId = consultId;

// 1) a first consultation (chargeable), then a second within 7 days (free follow-up)
const first = await doctor.post('/visits', {
  member_id: memberId, visit_date: dayIso(-2), complaint: 'Knee pain for two weeks',
  diagnosis: 'Knee pain', diagnosis_code: 'M25.5', plan: 'Analgesia and follow-up',
  service_ids: [consultId],
});
out.firstVisit = first.status;
const firstId = (first.location || '').split('/').pop();

const second = await doctor.post('/visits', {
  member_id: memberId, visit_date: dayIso(0), complaint: 'Follow-up on the knee',
  diagnosis: 'Knee pain follow-up', diagnosis_code: 'M25.5', plan: 'Continue treatment',
  service_ids: [consultId],
});
out.secondVisit = second.status;
const secondId = (second.location || '').split('/').pop();
const secondPage = await doctor.get(`/visits/${secondId}`);
out.secondShowsFree = secondPage.text.includes('Free follow-up');
out.secondShowsAuto = secondPage.text.includes('Approved');

// 2) a hospital encounter under a different specialty is chargeable
const hospital = new Client();
await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);
const hForm = await hospital.get('/visits/new');
out.hospitalFormStatus = hForm.status;
const specIds = [...hForm.text.matchAll(/name="specialty_id"[\s\S]*?<\/select>/g)].map((m) => m[0])
  .flatMap((block) => [...block.matchAll(/<option value="(\d+)">([^<]+)<\/option>/g)].map((m) => [m[1], m[2].trim()]));
out.specialtyOptions = specIds.length;
const cardio = (specIds.find(([, name]) => name === 'Cardiology') || [])[0];
const paid = await hospital.post('/visits', {
  member_id: memberId, visit_date: dayIso(0), complaint: 'Palpitations',
  diagnosis: 'Palpitations', diagnosis_code: 'R00.2', plan: 'ECG and follow-up',
  specialty_id: cardio, service_ids: [consultId],
});
out.hospitalVisit = paid.status;
const paidId = (paid.location || '').split('/').pop();
const paidPage = await hospital.get(`/visits/${paidId}`);
out.hospitalShowsChargeable = paidPage.text.includes('Chargeable');
out.hospitalAutoApproved = paidPage.text.includes('Approved');

out.firstVisitNo = (firstPageNo(await doctor.get(`/visits/${firstId}`)));
function firstPageNo(page) { return (page.text.match(/(VIS-\d{4}-\d{4})/) || [])[1] || null; }
out.secondVisitNo = (await doctor.get(`/visits/${secondId}`)).text.match(/(VIS-\d{4}-\d{4})/)?.[1] || null;

// 3) the claim on the free follow-up is zero
const claims = new Client();
await claims.login('claims@demo.local', PASSWORD);
const list = await claims.get('/claims?tab=all');
const claimIds = [...new Set([...list.text.matchAll(/\/claims\/(\d+)/g)].map((m) => m[1]))];
for (const id of claimIds.slice(0, 8)) {
  const page = await claims.get(`/claims/${id}`);
  if (page.text.includes(out.secondVisitNo || '###') || page.text.includes('Free follow-up')) {
    out.freeClaimId = id;
    out.freeClaimShowsFree = page.text.includes('Free follow-up');
    out.freeClaimZero = /Net payable<\/td><td class="num">0\.00/.test(page.text) || page.text.includes('0.00\u00A0EGP');
    break;
  }
}

console.log(JSON.stringify(out, null, 2));
