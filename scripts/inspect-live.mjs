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
const claims = await login('claims@demo.local', 'Pilot@12345');
const hospital = await login('hospital@demo.local', 'Provider@2026');
const list = await (await fetch(BASE + '/claims', { headers: claims() })).text();
const ids = [...list.matchAll(/\/claims\/(\d+)/g)].map((m) => m[1]).slice(0, 3);
for (const id of ids) {
  const html = await (await fetch(BASE + '/claims/' + id, { headers: claims() })).text();
  const amounts = [...new Set([...html.matchAll(/([\d,]+\.\d\d)/g)].map((m) => m[1]))];
  console.log('claim', id, 'amounts:', amounts.slice(0, 8).join(' | '));
}
const portal = await (await fetch(BASE + '/portal', { headers: hospital() })).text();
const labels = [...portal.matchAll(/class="label">([^<]+)</g)].map((m) => m[1].trim()).slice(0, 6);
const values = [...portal.matchAll(/class="value[^"]*">([^<]+)</g)].map((m) => m[1].trim()).slice(0, 6);
console.log('portal labels:', JSON.stringify(labels));
console.log('portal values:', JSON.stringify(values));
