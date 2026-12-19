// يضيف استشارة + أشعة لكشف موجود على الموقع الحي، وبعدها مركز الأشعة يستلم ويسلّم
const BASE = 'https://selfcare-pilot.onrender.com';
const VISIT = process.argv[2] || '14';

function client() {
  const jar = new Map(); let csrf = '';
  return {
    async raw(path, { method = 'GET', form } = {}) {
      const h = {}; if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      let body; if (form) { body = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
      const res = await fetch(BASE + path, { method, headers: h, body, redirect: 'manual' });
      for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); if (i > 0) jar.set(p.slice(0, i), p.slice(i + 1)); }
      const t = await res.text(); const m = t.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
      return { status: res.status, location: res.headers.get('location'), text: t };
    },
    get(p) { return this.raw(p); },
    post(p, f = {}) { return this.raw(p, { method: 'POST', form: { _csrf: csrf, ...f } }); },
    async login(email, password) { await this.get('/login'); const r = await this.post('/login', { email, password }); if (r.location) await this.get(r.location); return r; },
    actAs(id) { jar.set('sc_act_as', String(id)); },
  };
}

const doc = client();
await doc.login('doctor.ortho@demo.local', 'Provider@2026');
const catalog = await doc.get('/catalog');
const ids = {};
for (const m of catalog.text.matchAll(/([A-Z]{2,10}-[A-Z0-9]{1,6})[\s\S]{0,300}?\/visits\/\d+\/services[\s\S]{0,200}?value="(\d+)"/g)) ids[m[1]] = m[2];
if (!Object.keys(ids).length) {
  for (const m of catalog.text.matchAll(/value="(\d+)"[^>]*>[\s\S]{0,120}?([A-Z]{2,10}-[A-Z0-9]{1,6})/g)) ids[m[2]] = m[1];
}
console.log('catalog codes found:', Object.keys(ids).join(','));

const visit = await doc.get(`/visits/${VISIT}`);
const form = visit.text;
const serviceOptions = {};
for (const m of form.matchAll(/<option value="(\d+)"[^>]*>\s*([^<]*?)\s*\(\s*([A-Z]{2,10}-[A-Z0-9]{1,6})\s*\)/g)) serviceOptions[m[3]] = m[1];
console.log('visit form service options:', Object.keys(serviceOptions).join(','));
const pick = serviceOptions['CONSULT-01'] || ids['CONSULT-01'];
const mri = serviceOptions['RAD-MRI'] || ids['RAD-MRI'];
for (const [code, id] of [['CONSULT-01', pick], ['RAD-MRI', mri]]) {
  if (!id) { console.log(code, 'id missing'); continue; }
  const r = await doc.post(`/visits/${VISIT}/services`, { service_id: id });
  console.log('add', code, r.status, r.location || '');
}
