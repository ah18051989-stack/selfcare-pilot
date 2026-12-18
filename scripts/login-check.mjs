const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const accounts = [
  ['admin@demo.local', 'Pilot@12345'], ['approvals@demo.local', 'Pilot@12345'],
  ['claims@demo.local', 'Pilot@12345'], ['member@demo.local', 'Pilot@12345'],
  ['hospital@demo.local', 'Provider@2026'], ['doctor.ortho@demo.local', 'Provider@2026'],
  ['pharmacy@demo.local', 'Provider@2026'],
];
let ok = 0;
for (const [email, password] of accounts) {
  const res = await fetch(BASE + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, password, next: '' }).toString(),
  });
  const loc = res.headers.get('location') || '';
  const good = [302, 303].includes(res.status) && loc && !loc.includes('/login');
  if (good) ok += 1;
  console.log(`${good ? 'PASS' : 'FAIL'} ${email} status=${res.status} -> ${loc}`);
}
console.log(`accounts ${ok}/${accounts.length}`);
