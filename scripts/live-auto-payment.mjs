// إثبات حي: المطالبة المجمعة بتتحول للسداد لوحدها بعد قرار الكليمز، والكليمز بتسددها في خطوة واحدة
import pg from 'pg';
import fs from 'fs';

const BASE = 'https://selfcare-pilot.onrender.com';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

const mk = () => {
  const cookies = new Map();
  return {
    csrf: '',
    absorb(res) { for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); const v = p.slice(i + 1); if (!v) cookies.delete(p.slice(0, i)); else cookies.set(p.slice(0, i), v); } },
    async req(path, method = 'GET', form) {
      const headers = {};
      if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => k + '=' + v).join('; ');
      let body;
      if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
      const res = await fetch(BASE + path, { method, headers, body, redirect: 'manual' });
      this.absorb(res);
      const text = await res.text();
      const m = text.match(/name="_csrf" value="([^"]+)"/);
      if (m) this.csrf = m[1];
      return { status: res.status, location: res.headers.get('location'), text };
    },
    async login(email, password) { await this.req('/login'); return this.req('/login', 'POST', { email, password, _csrf: this.csrf }); },
  };
};
const egp = (p) => (Number(p || 0) / 100).toFixed(2);

const desk = mk();
const login = await desk.login('claims@demo.local', 'Pilot@12345');
console.log(`0) دخول الكليمز: HTTP ${login.status}`);

// 1) اختيار مطالبة مجمعة وصلت للمرحلة المالية
const batch = (await db.query(`SELECT * FROM claim_batches WHERE period_year IS NULL AND status = 'financial' ORDER BY id DESC LIMIT 1`)).rows[0];
if (!batch) { console.log('مفيش مطالبة مجمعة في المرحلة المالية'); process.exit(0); }
const before = (await db.query('SELECT COALESCE(SUM(net_payable_piasters),0) AS net, COALESCE(SUM(paid_piasters),0) AS paid, COUNT(*) AS n FROM claims WHERE batch_id = $1', [batch.id])).rows[0];
console.log(`1) ${batch.batch_no}: صافي ${egp(before.net)}، مسدد ${egp(before.paid)}، فواتير ${before.n}`);

// 2) قرار الكليمز: قفل المراجعة المالية
await desk.req('/claims/batch/' + batch.id);
const closed = await desk.req(`/claims/batch/${batch.id}/stage`, 'POST', { stage: 'closed', _csrf: desk.csrf });
console.log(`2) قفل القرار: HTTP ${closed.status}`);

const due = (await db.query('SELECT * FROM settlement_dues WHERE batch_id = $1', [batch.id])).rows[0];
console.log(due
  ? `3) مستحق اتولد لوحده: ${egp(due.amount_piasters)} — استحقاق ${String(due.due_at).slice(0, 10)} — الحالة ${due.status}`
  : '3) مفيش مستحق اتولد');

// 3) طابور السداد في الكليمز
const queue = await desk.req('/payments');
console.log(`4) صفحة السداد فيها الطابور: ${queue.text.includes(batch.batch_no) ? 'أيوه' : 'لأ'} — HTTP ${queue.status}`);

if (due) {
  const pay = await desk.req(`/payments/dues/${due.id}/pay`, 'POST', { method: 'bank_transfer', reference: 'AUTO-DUE-1', _csrf: desk.csrf });
  const after = (await db.query('SELECT COALESCE(SUM(paid_piasters),0) AS paid FROM claims WHERE batch_id = $1', [batch.id])).rows[0];
  const dueAfter = (await db.query('SELECT * FROM settlement_dues WHERE id = $1', [due.id])).rows[0];
  const batchAfter = (await db.query('SELECT status FROM claim_batches WHERE id = $1', [batch.id])).rows[0];
  console.log(`5) السداد: HTTP ${pay.status} — المسدد بقى ${egp(after.paid)} — المستحق ${dueAfter.status} — الباتش ${batchAfter.status}`);
}

// 4) صورة عامة للطابور
const open = (await db.query(`SELECT d.id, cb.batch_no, d.amount_piasters, d.due_at FROM settlement_dues d
  JOIN claim_batches cb ON cb.id = d.batch_id WHERE d.status = 'due' ORDER BY d.due_at`)).rows;
console.log('6) المستحقات المفتوحة: ' + (open.length ? open.map((r) => `${r.batch_no} ${egp(r.amount_piasters)} (${String(r.due_at).slice(0, 10)})`).join(' · ') : 'مفيش'));
await db.end();
