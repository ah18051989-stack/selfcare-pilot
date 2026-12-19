// تكملة الإثبات على المطالبة BT-2026-0006 (مقفولة وتحت السداد)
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
const log = (s) => console.log(s);

const batch = (await db.query("SELECT * FROM claim_batches WHERE batch_no = 'BT-2026-0006'")).rows[0];
const invoices = (await db.query('SELECT * FROM claims WHERE batch_id = $1 ORDER BY batch_position', [batch.id])).rows;
log(`المطالبة ${batch.batch_no}: ${invoices.length} فاتورة — ${invoices.map((i) => `${i.invoice_no} صافي ${egp(i.net_payable_piasters)}`).join(' | ')}`);

const desk = mk();
await desk.login('claims@demo.local', 'Pilot@12345');
const prov = mk();
const provider = (await db.query("SELECT u.email FROM providers p JOIN users u ON u.provider_id = p.id WHERE p.id = $1 AND u.role='provider'", [batch.provider_id])).rows[0];
await prov.login(provider.email, 'Provider@2026');

const ledgerBefore = (await db.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_piasters),0)::int AS total FROM member_ledger')).rows[0];

// استقطاعين: طبي على الفاتورة الأولى (محتاج رد)، وتجاوز الحد الأقصى على التانية (نهائي)
await desk.req('/claims/batch/' + batch.id);
const d1 = await desk.req(`/claims/batch/${batch.id}/deductions`, 'POST', {
  claim_id: String(invoices[0].id), category: 'medical', amount: '50.00', reason: 'التقرير الطبي مش موضح التشخيص الكافي', _csrf: desk.csrf,
});
const d2 = await desk.req(`/claims/batch/${batch.id}/deductions`, 'POST', {
  claim_id: String(invoices[invoices.length - 1].id), category: 'max_limit', amount: '20.00', reason: 'تجاوز الحد الأقصى للخدمة', _csrf: desk.csrf,
});
const deds = (await db.query('SELECT * FROM claim_deductions WHERE batch_id = $1 ORDER BY id', [batch.id])).rows;
log(`1) استقطاعين: ${deds.map((d) => `${d.category} ${egp(d.amount_piasters)} → ${d.status}`).join(' | ')} — HTTP ${d1.status}/${d2.status}`);

// إشعار مقدم الخدمة
const note = (await db.query("SELECT title FROM notifications WHERE title LIKE '%استقطاع%' ORDER BY id DESC LIMIT 1")).rows[0];
log(`2) إشعار مقدم الخدمة: ${note ? note.title : 'مفيش'}`);

// مقدم الخدمة يرفض الطبي بسبب
await prov.req('/batches/' + batch.id);
const reject = await prov.req(`/batches/${batch.id}/deductions/${deds[0].id}/respond`, 'POST', {
  action: 'reject', response: 'التقرير الطبي مرفق وفيه التشخيص وخطة العلاج كاملة', _csrf: prov.csrf,
});
const afterReject = (await db.query('SELECT status, provider_action FROM claim_deductions WHERE id = $1', [deds[0].id])).rows[0];
log(`3) مقدم الخدمة رفض الاستقطاع الطبي — HTTP ${reject.status} | الحالة ${afterReject.status} / ${afterReject.provider_action}`);

// الكليمز تقرر: رد جزء 30 من 50
await desk.req('/claims/batch/' + batch.id);
const decide = await desk.req(`/claims/batch/${batch.id}/deductions/${deds[0].id}/decide`, 'POST', {
  decision: 'partial', refund_amount: '30.00', note: 'قبلنا 30 وسيبنا 20', _csrf: desk.csrf,
});
log(`4) قرار الكليمز (رد جزء 30 من 50) — HTTP ${decide.status}`);

const fin = (await db.query('SELECT * FROM claim_batches WHERE id = $1', [batch.id])).rows[0];
for (const d of (await db.query('SELECT * FROM claim_deductions WHERE batch_id = $1 ORDER BY id', [batch.id])).rows) {
  log(`   استقطاع ${d.category}: ${egp(d.amount_piasters)} | رد ${egp(d.refund_piasters)} | ${d.status}`);
}
log(`5) ${fin.batch_no}: إجمالي الاستقطاع ${egp(fin.final_deduction_piasters)} | إشعار خصم ${egp(fin.notice_piasters)} | المردود ${egp(fin.refunded_piasters)} | حالة الاستقطاعات ${fin.deduction_status}`);

const ledgerAfter = (await db.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_piasters),0)::int AS total FROM member_ledger')).rows[0];
log(`6) رصيد المشترك: قبل ${ledgerBefore.n} حركة/${egp(ledgerBefore.total)} — بعد ${ledgerAfter.n} حركة/${egp(ledgerAfter.total)}`);

const view = await prov.req('/batches/' + batch.id);
log(`7) صفحة مقدم الخدمة: HTTP ${view.status} | فورم رد استقطاع: ${view.text.includes('/respond')} | فورم إضافة استقطاع: ${view.text.includes('/deductions"')}`);
await db.end();
