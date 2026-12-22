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
const hospital = await login('hospital@demo.local', 'Provider@2026');
const pharmacy = await login('pharmacy@demo.local', 'Provider@2026');
const form = await (await fetch(BASE + '/portal/requests/new', { headers: hospital.hdr() })).text();
const csrf = (form.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
const post = await fetch(BASE + '/portal/requests', { method: 'POST', headers: { ...hospital.hdr(), 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ _csrf: csrf, member_id: '5', service_id: '3', amount: '3500', diagnosis_code: 'I10', diagnosis: 'اختبار منع حد المرات على النسخة اللايف' }).toString(), redirect: 'manual' });
const text = await post.text();
const snippet = (text.match(/[^<>]{0,80}(?:limit|حد)[^<>]{0,120}/i) || [])[0] || '(no message)';
console.log('2) count limit — status', post.status, '|', snippet.trim().slice(0, 160));
const dform = await (await fetch(BASE + '/dispense/new', { headers: pharmacy.hdr() })).text();
const dcsrf = (dform.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
const dpost = await fetch(BASE + '/dispense', { method: 'POST', headers: { ...pharmacy.hdr(), 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ _csrf: dcsrf, member_code: 'EMP-1001', drug_ids: '1', dose_1: '1', times_1: '1', days_1: '3' }).toString(), redirect: 'manual' });
const dtext = await dpost.text();
const dsnippet = (dtext.match(/[^<>]{0,80}(?:prescription|روشتة)[^<>]{0,120}/i) || [])[0] || '(no message)';
console.log('3) pharmacy no approval/no prescription — status', dpost.status, '|', dsnippet.trim().slice(0, 160));
