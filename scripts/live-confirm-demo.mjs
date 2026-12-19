// تجهيز بيانات الديمو على الموقع الحي لصور التأكيد: كشف متوافق (بيقف على المشترك) + أشعة متسلّمة (مستنية تأكيد المشترك)
const BASE = 'https://selfcare-pilot.onrender.com';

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

const today = new Date().toISOString().slice(0, 10);

// 1) الطبيب: كشف فيه استشارة (CONSULT-01) + أشعة (RAD-MRI) للمشترك Mona
const doc = client();
await doc.login('doctor.ortho@demo.local', 'Provider@2026');
const form = await doc.get('/visits/new');
const found = await doc.get('/visits/members?q=' + encodeURIComponent('Mona'));
let memberId = null;
try { memberId = String(JSON.parse(found.text).members[0].id); } catch { memberId = null; }
console.log('member from search:', memberId);
const picks = {};
for (const m of form.text.matchAll(/name="service_ids" value="(\d+)"[\s\S]{0,400}?\(\s*([A-Z]+-[A-Z0-9]+)\s*\)/g)) picks[m[2]] = m[1];
console.log('member:', memberId, 'codes:', Object.keys(picks).join(','));
const ids = [picks['CONSULT-01'], picks['RAD-MRI']].filter(Boolean);
const made = await doc.post('/visits', {
  member_id: memberId || '4', visit_date: today, complaint: 'ألم أسفل الظهر', diagnosis_code: 'M54.5',
  diagnosis: 'ألم أسفل الظهر', plan: 'أشعة رنين', service_ids: ids.length ? ids : [],
});
console.log('encounter:', made.status, made.location);
if (made.status === 400) {
  const msg = (made.text.match(/flash[^>]*>([^<]{5,200})/) || [])[1];
  console.log('rejection:', (msg || '').trim().slice(0, 200));
}

// 2) الأدمن شغّال كمركز الأشعة: يستلم الأشعة ويسلّمها
const admin = client();
await admin.login('ahmed@demo.local', 'Pilot@12345');
await admin.get('/visits/new?provider=4');
admin.actAs(4);
const queue = await admin.get('/perform');
const reqIds = [...queue.text.matchAll(/action="\/perform\/(\d+)\/receive"/g)].map((m) => m[1]);
console.log('radiology requests ready to receive:', reqIds.length);
for (const id of reqIds.slice(0, 2)) {
  const r1 = await admin.post(`/perform/${id}/receive`, {});
  const r2 = await admin.post(`/perform/${id}/deliver`, {});
  console.log('request', id, 'receive', r1.status, 'deliver', r2.status);
}
