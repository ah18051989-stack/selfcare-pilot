const BASE = 'https://selfcare-pilot.onrender.com';
const ACCOUNTS = [
  ['ahmed@demo.local', 'Pilot@12345'], ['admin@demo.local', 'Pilot@12345'],
  ['approvals@demo.local', 'Pilot@12345'], ['claims@demo.local', 'Pilot@12345'],
  ['member@demo.local', 'Pilot@12345'], ['policy@demo.local', 'Pilot@12345'],
  ['hospital@demo.local', 'Provider@2026'], ['doctor.ortho@demo.local', 'Provider@2026'],
  ['pharmacy@demo.local', 'Provider@2026'], ['lab@demo.local', 'Provider@2026'], ['scan@demo.local', 'Provider@2026'],
];
for (const [email, pass] of ACCOUNTS) {
  const jar = new Map();
  const ab = (r) => { for (const c of (r.headers.getSetCookie?.() || [])) { const p = c.split(';')[0], i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); } };
  const hdr = () => ({ cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') });
  let r = await fetch(BASE + '/login', { headers: hdr(), redirect: 'manual' }); ab(r);
  const html = await r.text();
  const csrf = (html.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
  r = await fetch(BASE + '/login', { method: 'POST', headers: { ...hdr(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf, email, password: pass }).toString(), redirect: 'manual' });
  ab(r);
  const loc = r.headers.get('location') || '';
  console.log(email.padEnd(26), r.status, loc || '(no redirect)');
}
