const BASE = 'https://selfcare-pilot.onrender.com';
const jar = new Map();
const ab = (r) => { for (const c of (r.headers.getSetCookie?.() || [])) { const p = c.split(';')[0], i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); } };
const hdr = () => ({ cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') });
let r = await fetch(BASE + '/login', { headers: hdr(), redirect: 'manual' }); ab(r);
const html = await r.text();
const csrf = (html.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
r = await fetch(BASE + '/login', { method: 'POST', headers: { ...hdr(), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, email: 'claims@demo.local', password: 'Pilot@12345' }).toString(), redirect: 'manual' }); ab(r);
const list = await (await fetch(BASE + '/claims', { headers: hdr() })).text();
const id = [...list.matchAll(/href="\/claims\/(\d+)"/g)].map((m) => m[1])[0];
const page = await (await fetch(BASE + '/claims/' + id, { headers: hdr() })).text();
const rows = [...page.matchAll(/<tr[^>]*>([\s\S]{0,240}?)<\/tr>/g)]
  .map((m) => m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).filter((s) => /\d/.test(s)).slice(0, 12);
console.log('claim', id);
rows.forEach((x) => console.log(' |', x.slice(0, 120)));
