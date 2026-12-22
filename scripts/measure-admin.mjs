const BASE = 'https://selfcare-pilot.onrender.com';
const jar = new Map();
const ab = (r) => { for (const c of (r.headers.getSetCookie?.() || [])) { const p = c.split(';')[0], i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); } };
const hdr = () => ({ cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') });
let r = await fetch(BASE + '/login', { headers: hdr(), redirect: 'manual' }); ab(r);
const html = await r.text();
const csrf = (html.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
r = await fetch(BASE + '/login', { method: 'POST', headers: { ...hdr(), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, email: 'admin@demo.local', password: 'Pilot@12345' }).toString(), redirect: 'manual' }); ab(r);
const times = [];
for (let i = 0; i < 5; i += 1) {
  const t = Date.now();
  const res = await fetch(BASE + '/admin', { headers: hdr(), signal: AbortSignal.timeout(60000) });
  await res.text();
  times.push(Date.now() - t);
  if (i === 0) await new Promise((s) => setTimeout(s, 2000));
}
console.log('/admin runs:', times.join(', '), 'ms');
