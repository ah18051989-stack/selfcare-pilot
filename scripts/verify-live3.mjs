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
const claims = await login('claims@demo.local', 'Pilot@12345');
const hospital = await login('hospital@demo.local', 'Provider@2026');
const pharmacy = await login('pharmacy@demo.local', 'Provider@2026');
const admin = await login('admin@demo.local', 'Pilot@12345');

// ١) شاشة المطالبة: رقم ملزم واحد + الأرقام المرجعية مطوية
const claimPage = await (await fetch(BASE + '/claims/61', { headers: claims.hdr() })).text();
const hasBinding = claimPage.includes('Binding amount') || claimPage.includes('المبلغ الملزم');
const hasDetails = claimPage.includes('Reference numbers') || claimPage.includes('أرقام مرجعية');
console.log('1) claim 61 — binding amount:', hasBinding ? '✅' : '❌', '| reference numbers collapsed:', hasDetails ? '✅' : '❌');

// ٢) حد المرات منع: طلب رنين لمشترك استهلك حده (member 5، RAD-MRI حدها 2 ومستخدم 3)
const newForm = await (await fetch(BASE + '/portal/requests/new?member_q=EMP-2000', { headers: hospital.hdr() })).text();
const csrf2 = (newForm.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
const svcId = (newForm.match(/name="service_id"[\s\S]{0,400}?value="(\d+)"/) || [])[1] || '';
const blocked = await fetch(BASE + '/portal/requests', { method: 'POST', headers: { ...hospital.hdr(), 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ _csrf: csrf2, member_id: '5', service_id: svcId, amount: '3500', diagnosis_code: 'I10', diagnosis: 'اختبار منع حد المرات على النسخة اللايف' }).toString(), redirect: 'manual' });
const body = await blocked.text();
console.log('2) count limit — status', blocked.status, '| message shown:', /limit|حد/i.test(body) ? '✅' : '❌');

// ٣) الصيدلية: صرف بدون موافقة وبدون روشتة لازم يترفض
const dispForm = await (await fetch(BASE + '/dispense/new?member=EMP-2000', { headers: pharmacy.hdr() })).text();
const csrf3 = (dispForm.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
const drugId = (dispForm.match(/name="drug_ids"[\s\S]{0,300}?value="(\d+)"/) || [])[1] || '1';
const noRx = await fetch(BASE + '/dispense', { method: 'POST', headers: { ...pharmacy.hdr(), 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ _csrf: csrf3, member_code: 'EMP-2000', drug_ids: drugId, ['dose_' + drugId]: '1', ['times_' + drugId]: '1', ['days_' + drugId]: '3' }).toString(), redirect: 'manual' });
const rxBody = await noRx.text();
console.log('3) pharmacy without approval/prescription — status', noRx.status, '| refused:', (noRx.status === 409 || noRx.status === 400) ? '✅' : '❌', '|', /prescription|روشتة/i.test(rxBody) ? 'message ok' : 'no message');

// ٤) /admin ثلاث قياسات دافئة
const times = [];
for (let i = 0; i < 3; i += 1) {
  const t = Date.now();
  const r = await fetch(BASE + '/admin', { headers: admin.hdr(), signal: AbortSignal.timeout(60000) });
  await r.text();
  times.push(Date.now() - t);
}
console.log('4) /admin warm runs:', times.join(', '), 'ms');
