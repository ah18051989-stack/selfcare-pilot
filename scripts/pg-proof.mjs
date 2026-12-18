// إثبات إن البيانات بتفضل بعد إعادة تشغيل الخدمة (Postgres)
// الاستخدام:
//   BASE_URL=... node scripts/pg-proof.mjs create      → بيعمل طلب + موافقة + صرف وبيطبع JSON
//   BASE_URL=... node scripts/pg-proof.mjs verify '<json>'  → بيتأكد إنهم لسه موجودين بنفس الحالة
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

class Client {
  constructor(name) { this.name = name; this.cookies = new Map(); this.csrf = ''; }
  async raw(method, path, { form, json } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    if (json) { body = JSON.stringify(json); headers['content-type'] = 'application/json'; }
    const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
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

const ids = (text, re) => [...text.matchAll(re)].map((m) => m[1]);
const has = (text, s) => text.includes(s);

async function create() {
  const health = await fetch(BASE + '/healthz').then((r) => r.json());

  const member = new Client('member');
  await member.login('member@demo.local', PASSWORD);
  const home = await member.get('/member/requests');
  const serviceIds = [...new Set(ids(home.text, /name="service_id"[^>]*>[\s\S]{0,400}?value="(\d+)"/g))];
  const form = await member.get('/member/requests/new');
  const svc = ids(form.text, /<option value="(\d+)"/g);
  const prov = ids(form.text, /name="provider_id"[\s\S]{0,2000}?<option value="(\d+)"/g);
  const svcId = svc[0] || '1';
  const provId = prov[0] || '1';
  const created = await member.post('/member/requests', {
    service_id: svcId, provider_id: provId,
    medical_recommendation: 'إثبات استمرارية البيانات بعد إعادة تشغيل الخدمة',
    estimated_amount: '1200',
  });
  const list = await member.get('/member/requests');
  const reqNos = [...new Set(ids(list.text, /(REQ-\d{4}-\d{4})/g))];
  const newest = reqNos.sort().pop();

  const approvals = new Client('approvals');
  await approvals.login('approvals@demo.local', PASSWORD);
  const queue = await approvals.get('/approvals');
  const pending = [...new Set(ids(queue.text, /\/approvals\/(\d+)/g))];
  let decided = '';
  for (const rid of pending.reverse()) {
    const page = await approvals.get(`/approvals/${rid}`);
    if (!has(page.text, newest)) continue;
    const r = await approvals.post(`/approvals/${rid}/decide`, { action: 'approve', reason: 'موافقة إثبات الاستمرارية' });
    decided = r.status;
    break;
  }

  const pharmacy = new Client('pharmacy');
  await pharmacy.login('pharmacy@demo.local', PROVIDER_PASSWORD);
  const dispNew = await pharmacy.get('/dispense/new?member=EMP-1001');
  const drugIds = [...new Set(ids(dispNew.text, /name="drug_ids" value="(\d+)"/g))];
  const pick = drugIds[drugIds.length - 1];
  let dispNo = '';
  if (pick) {
    const d = await pharmacy.post('/dispense', {
      member_code: 'EMP-1001', drug_ids: pick, [`dose_${pick}`]: '1', [`times_${pick}`]: '2', [`days_${pick}`]: '10',
      note: 'صرف إثبات الاستمرارية', confirm_recent: '1',
    });
    const receipt = await pharmacy.get(d.location || '/dispense');
    dispNo = (receipt.text.match(/(DSP-\d{4}-\d{4})/) || [])[1] || '';
  }

  return { version: health.version, request_no: newest || '', decide_status: decided, dispense_no: dispNo };
}

async function verify(spec) {
  const out = { version: '', request: null, dispense: null };
  const health = await fetch(BASE + '/healthz').then((r) => r.json());
  out.version = health.version;

  const member = new Client('member');
  await member.login('member@demo.local', PASSWORD);
  const list = await member.get('/member/requests');
  out.request = spec.request_no && has(list.text, spec.request_no);
  const detail = spec.request_no ? await member.get('/member/requests') : null;
  out.request_approved = Boolean(detail && has(detail.text, 'معتمد'));

  const pharmacy = new Client('pharmacy');
  await pharmacy.login('pharmacy@demo.local', PROVIDER_PASSWORD);
  const disp = await pharmacy.get('/dispense');
  out.dispense = Boolean(spec.dispense_no) && has(disp.text, spec.dispense_no);
  return out;
}

const mode = process.argv[2] || 'create';
if (mode === 'create') {
  const res = await create();
  console.log(JSON.stringify(res));
} else {
  const spec = JSON.parse(process.argv[3] || '{}');
  console.log(JSON.stringify(await verify(spec)));
}
