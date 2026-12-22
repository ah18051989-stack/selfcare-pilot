// تحقق من قسم «التواريخ والسجل» على النسخة اللايف: كل شاشة كيان تعرض التواريخ والمنفّذ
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
  return { hdr, jar };
};
const inspect = (label, html) => {
  const hasSection = /التواريخ والسجل|Dates and history/.test(html);
  const m = html.match(/(\d+)\/(\d+)\s*(?:مسجل|recorded)/);
  const auditRows = (html.match(/سجل التدقيق|Audit log/) ? 1 : 0);
  return `${label}: section=${hasSection} dates=${m ? m[0] : 'n/a'} auditLog=${Boolean(auditRows)}`;
};
const staff = await login('claims@demo.local', 'Pilot@12345');
const claims = await (await fetch(BASE + '/claims', { headers: staff.hdr() })).text();
const claimIds = [...claims.matchAll(/\/claims\/(\d+)/g)].map((x) => x[1]).slice(0, 3);
for (const id of claimIds) {
  const h = await (await fetch(BASE + `/claims/${id}`, { headers: staff.hdr() })).text();
  console.log(inspect(`claim ${id}`, h));
}
const appr = await login('approvals@demo.local', 'Pilot@12345');
const list = await (await fetch(BASE + '/approvals', { headers: appr.hdr() })).text();
const reqIds = [...list.matchAll(/\/approvals\/(\d+)/g)].map((x) => x[1]).slice(0, 2);
for (const id of reqIds) {
  const h = await (await fetch(BASE + `/approvals/${id}`, { headers: appr.hdr() })).text();
  console.log(inspect(`request ${id}`, h));
}
const sett = await (await fetch(BASE + '/settlement', { headers: staff.hdr() })).text();
const batchIds = [...sett.matchAll(/\/settlement\/(\d+)/g)].map((x) => x[1]).slice(0, 2);
for (const id of batchIds) {
  const h = await (await fetch(BASE + `/settlement/${id}`, { headers: staff.hdr() })).text();
  console.log(inspect(`batch ${id}`, h));
}
const doc = await login('doctor.ortho@demo.local', 'Provider@2026');
const vlist = await (await fetch(BASE + '/visits', { headers: doc.hdr() })).text();
const vIds = [...vlist.matchAll(/\/visits\/(\d+)/g)].map((x) => x[1]).slice(0, 2);
for (const id of vIds) {
  const h = await (await fetch(BASE + `/visits/${id}`, { headers: doc.hdr() })).text();
  console.log(inspect(`visit ${id}`, h));
}
