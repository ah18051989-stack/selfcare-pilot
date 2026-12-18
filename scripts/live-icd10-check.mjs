// Live check for ICD-10: raise a request that carries a code, approve it, and confirm the code
// reaches the claim and the diagnosis report. Creates one demo request.
const BASE = process.env.BASE_URL || 'https://selfcare-pilot.onrender.com';
const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

class Client {
  constructor(name) { this.name = name; this.cookies = new Map(); this.csrf = ''; }
  async raw(method, path, { form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      const k = pair.slice(0, i); const v = pair.slice(i + 1);
      if (v) this.cookies.set(k, v); else this.cookies.delete(k);
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') || '' };
  }
  get(path) { return this.raw('GET', path); }
  async post(path, fields = {}, { csrf = true } = {}) {
    if (csrf && !this.csrf) await this.get('/');
    return this.raw('POST', path, { form: csrf ? { _csrf: this.csrf, ...fields } : { ...fields } });
  }
  async login(email, password) {
    const r = await this.post('/login', { email, password, next: '' }, { csrf: false });
    return [302, 303].includes(r.status);
  }
}

const out = {};
const accounts = [
  ['admin@demo.local', PASSWORD], ['approvals@demo.local', PASSWORD], ['claims@demo.local', PASSWORD],
  ['member@demo.local', PASSWORD], ['hospital@demo.local', PROVIDER_PASSWORD],
  ['doctor.ortho@demo.local', PROVIDER_PASSWORD], ['pharmacy@demo.local', PROVIDER_PASSWORD],
];
out.logins = [];
for (const [email, password] of accounts) {
  const c = new Client(email);
  const ok = await c.login(email, password);
  out.logins.push(`${email}:${ok ? 'ok' : 'FAIL'}`);
}

// 1) hospital raises a request that carries an ICD-10 code
const hospital = new Client('hospital');
await hospital.login('hospital@demo.local', PROVIDER_PASSWORD);
const form = await hospital.get('/portal/requests/new');
out.formHasIcdField = form.text.includes('Diagnosis code (ICD-10)');
const search = await hospital.get('/icd10/search?q=low%20back%20pain');
try { out.searchTop = JSON.parse(search.text).results[0]; } catch { out.searchTop = search.text.slice(0, 80); }

const memberId = (form.text.match(/<option value="(\d+)"[^>]*>\s*[^<]*EMP-1001/) || [])[1] || '4';
const serviceId = (form.text.match(/name="service_id"[\s\S]*?<option value="(\d+)"/) || [])[1] || '1';
const created = await hospital.post('/portal/requests', {
  member_id: memberId, service_id: serviceId, amount: '450',
  diagnosis: 'Mechanical low back pain for two weeks, no red flags', diagnosis_code: 'M54.5',
});
out.createStatus = created.status;
out.createdLocation = created.location;

// 2) approvals sees the code on the request, then approves it
const approvals = new Client('approvals');
await approvals.login('approvals@demo.local', PASSWORD);
const reqId = (created.location || '').split('/').pop();
const detail = reqId ? await approvals.get(`/approvals/${reqId}`) : { status: 0, text: '' };
out.requestStatus = detail.status;
out.requestShowsCode = detail.text.includes('M54.5');
out.requestShowsName = detail.text.includes('Low back pain');
if (detail.text.includes('name="action"')) {
  const decided = await approvals.post(`/approvals/${reqId}/decide`, { action: 'approve', reason: 'Meets the schedule.' });
  out.decideStatus = decided.status;
}

// 3) the claim carries the same code
const claims = new Client('claims');
await claims.login('claims@demo.local', PASSWORD);
const list = await claims.get('/claims?tab=all');
const claimIds = [...list.text.matchAll(/\/claims\/(\d+)/g)].map((m) => m[1]);
out.claimId = claimIds[0] || null;
if (out.claimId) {
  const claimPage = await claims.get(`/claims/${out.claimId}`);
  out.claimStatus = claimPage.status;
  out.claimShowsCode = claimPage.text.includes('M54.5');
}

// 4) the report groups by the code, and the code list screen shows the loaded set
const admin = new Client('admin');
await admin.login('admin@demo.local', PASSWORD);
const report = await admin.get('/reports/diagnoses?days=365');
out.reportStatus = report.status;
out.reportRenders = report.text.includes('Diagnosis report');
out.reportHasCode = report.text.includes('M54.5');
const icd = await admin.get('/admin/icd10');
out.icdPageStatus = icd.status;
out.icdCodesLoaded = (icd.text.match(/stat-value num">([\d,]+)</) || [])[1] || null;

console.log(JSON.stringify(out, null, 2));
