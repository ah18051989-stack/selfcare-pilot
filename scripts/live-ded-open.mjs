import pg from 'pg';
import fs from 'fs';
const BASE = 'https://selfcare-pilot.onrender.com';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt','utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
const cookies = new Map();
const absorb = (res) => { for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); const v = p.slice(i+1); if (!v) cookies.delete(p.slice(0,i)); else cookies.set(p.slice(0,i), v); } };
let csrf = '';
const req = async (path, method = 'GET', form) => {
  const headers = {}; if (cookies.size) headers.cookie = [...cookies].map(([k,v]) => k+'='+v).join('; ');
  let body; if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
  const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' }); absorb(res);
  const text = await res.text(); const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
  return { status: res.status, text };
};
await req('/login'); await req('/login','POST',{ email:'claims@demo.local', password:'Pilot@12345', _csrf: csrf });
const batch = (await db.query("SELECT * FROM claim_batches WHERE batch_no='BT-2026-0006'")).rows[0];
const inv = (await db.query('SELECT * FROM claims WHERE batch_id=$1 ORDER BY batch_position LIMIT 1',[batch.id])).rows[0];
await req('/claims/batch/' + batch.id);
const r = await req(`/claims/batch/${batch.id}/deductions`, 'POST', { claim_id: String(inv.id), category: 'documents', amount: '15.00', reason: 'ناقص تقرير المعمل الموقّع', _csrf: csrf });
console.log('deduction added HTTP', r.status);
console.log((await db.query('SELECT id, category, amount_piasters, status FROM claim_deductions WHERE batch_id=$1 ORDER BY id',[batch.id])).rows);
await db.end();
