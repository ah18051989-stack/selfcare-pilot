// كشف أسنان أول على الموقع الحي (حشو على السن 36) عشان نجرّب منع التكرار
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
    async login(e, pw) { await this.get('/login'); const r = await this.post('/login', { email: e, password: pw }); if (r.location) await this.get(r.location); return r; },
  };
}
const doc = client();
await doc.login('doctor.ortho@demo.local', 'Provider@2026');
const search = await doc.get('/visits/members?q=Mona');
const memberId = JSON.parse(search.text).members[0].id;
const form = await doc.get('/visits/new');
const opts = {};
for (const m of form.text.matchAll(/<option value="(\d+)"[^>]*>\s*([^<]*?)\s*\(\s*([A-Z]{2,10}-[A-Z0-9]{1,6})\s*\)/g)) opts[m[3]] = m[1];
const made = await doc.post('/visits', {
  member_id: String(memberId), visit_date: new Date().toISOString().slice(0, 10),
  complaint: 'ألم في ضرس', diagnosis_code: 'K02.9', diagnosis: 'تسوس', plan: 'حشو',
  service_ids: opts['DENT-FILL'], tooth_fdi: '36',
});
console.log('first dental encounter:', made.status, made.location || '');
if (made.status === 400) console.log('message:', (made.text.match(/flash[^>]*>([^<]{5,200})/) || [])[1]);
