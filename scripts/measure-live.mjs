const BASE = 'https://selfcare-pilot.onrender.com';
const login = async (email, pass) => {
  const jar = new Map();
  const ab = (r) => { for (const c of (r.headers.getSetCookie?.() || [])) { const p = c.split(';')[0], i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); } };
  const hdr = () => ({ cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') });
  let r = await fetch(BASE + '/login', { headers: hdr(), redirect: 'manual' }); ab(r);
  const html = await r.text();
  const csrf = (html.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
  r = await fetch(BASE + '/login', { method: 'POST', headers: { ...hdr(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf, email, password: pass }).toString(), redirect: 'manual' }); ab(r);
  return hdr;
};
const claimsJar = await login('claims@demo.local', 'Pilot@12345');
const adminJar = await login('admin@demo.local', 'Pilot@12345');
const hospitalJar = await login('hospital@demo.local', 'Provider@2026');
const targets = [['/settlement', claimsJar], ['/payments', claimsJar], ['/claims', claimsJar], ['/portal', hospitalJar], ['/admin', adminJar]];
for (const [path, hdr] of targets) {
  const times = [];
  for (let i = 0; i < 3; i += 1) {
    const t = Date.now();
    const r = await fetch(BASE + path, { headers: hdr(), redirect: 'manual', signal: AbortSignal.timeout(60000) });
    await r.text();
    times.push(Date.now() - t);
  }
  console.log(path.padEnd(14), 'status', 'runs', times.join(', '), 'ms | min', Math.min(...times));
}
