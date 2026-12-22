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
  return { hdr, csrf };
};
const h = await login('hospital@demo.local', 'Provider@2026');
const noSearch = await (await fetch(BASE + '/portal/requests', { headers: h.hdr() })).text();
const hasRows = /REQ-\d{4}-\d{4}/.test(noSearch);
console.log('بدون بحث: فيه طلبات؟', hasRows ? '❌ فيه' : '✅ مفيش');
const withSearch = await (await fetch(BASE + '/portal/requests?q=EMP-1001', { headers: h.hdr() })).text();
const rows = [...new Set([...withSearch.matchAll(/REQ-\d{4}-\d{4}/g)].map((m) => m[0]))];
console.log('بعد البحث برقم الكارنية EMP-1001: عدد الطلبات الظاهرة', rows.length, rows.slice(0, 3).join(', '));
const wrong = await (await fetch(BASE + '/portal/requests?q=1001', { headers: h.hdr() })).text();
console.log('بحث بجزء من الرقم (1001): طلبات؟', /REQ-\d{4}-\d{4}/.test(wrong) ? '❌ ظهرت' : '✅ مفيش');
const newForm = await (await fetch(BASE + '/portal/requests/new?member_q=EMP-1001', { headers: h.hdr() })).text();
console.log('فورم الطلب بعد البحث: فيه المشترك؟', newForm.includes('EMP-1001') ? '✅' : '❌');
const newFormEmpty = await (await fetch(BASE + '/portal/requests/new', { headers: h.hdr() })).text();
console.log('فورم الطلب بدون بحث: فيه اختيارات مشتركين؟', /option value="\d+"[^>]*>[^<]*Family/.test(newFormEmpty) ? '❌ فيه' : '✅ مفيش');
