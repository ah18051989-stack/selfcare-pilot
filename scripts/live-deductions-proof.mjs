// إثبات حي لدورة الاستقطاع: كليمز تحط استقطاع، مقدم الخدمة يرد، كليمز تقرر، والأرقام النهائية.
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

// 1) مقدم خدمة يبعت مطالبة مجمعة جديدة
const provider = (await db.query("SELECT p.id, p.name, u.email FROM providers p JOIN users u ON u.provider_id = p.id WHERE u.email = 'lab@demo.local'")).rows[0];
const pending = (await db.query(`SELECT id, claim_no, unit_price_piasters FROM claims WHERE provider_id = $1 AND batch_id IS NULL AND status IN ('received','calculated') ORDER BY id DESC LIMIT 2`, [provider.id])).rows;
if (!pending.length) { console.log('مفيش مطالبات جاهزة للمعمل — محتاجين نجرب على مطالبة موجودة'); }
const prov = mk();
await prov.login(provider.email, 'Provider@2026');
await prov.req('/batches');
const sent = await prov.req('/batches', 'POST', { claim_ids: pending.map((c) => String(c.id)).join(','), note: 'إثبات استقطاع', _csrf: prov.csrf });
const batch = (await db.query('SELECT * FROM claim_batches ORDER BY id DESC LIMIT 1')).rows[0];
log(`1) ${provider.name} بعت ${batch.batch_no} فيه ${pending.length} فاتورة — HTTP ${sent.status}`);

// 2) الكليمز: تسعير ثم مراحل حتى القفل (تحت السداد)
const desk = mk();
await desk.login('claims@demo.local', 'Pilot@12345');
for (const c of pending) {
  const row = (await db.query('SELECT * FROM claims WHERE id = $1', [c.id])).rows[0];
  if (!row.invoice_amount_piasters) {
    await desk.req('/claims/' + c.id);
    await desk.req(`/claims/${c.id}/calculate`, 'POST', { invoice_no: row.invoice_no || `INV-${c.id}`, invoice_amount: egp(row.unit_price_piasters), _csrf: desk.csrf });
  }
}
await desk.req('/claims/batch/' + batch.id);
for (const st of ['medical', 'financial', 'closed']) {
  const r = await desk.req(`/claims/batch/${batch.id}/stage`, 'POST', { stage: st, _csrf: desk.csrf });
  log(`2) ${batch.batch_no} -> ${st}: HTTP ${r.status}`);
}
const closed = (await db.query('SELECT * FROM claim_batches WHERE id = $1', [batch.id])).rows[0];
log(`   تحت السداد من: ${closed.under_payment_at}`);

// 3) الكليمز تحط استقطاعين: نقص مستندات وخصم طبي
const invoices = (await db.query('SELECT * FROM claims WHERE batch_id = $1 ORDER BY batch_position', [batch.id])).rows;
const first = invoices[0];
const second = invoices[1] || invoices[0];
const ledgerBefore = (await db.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_piasters),0)::int AS total FROM member_ledger')).rows[0];
await desk.req('/claims/batch/' + batch.id);
const ded1 = await desk.req(`/claims/batch/${batch.id}/deductions`, {
  claim_id: String(first.id), category: 'medical', amount: '50.00', reason: 'التقرير الطبي مش موضح التشخيص الكافي', _csrf: desk.csrf,
});
const ded2 = await desk.req(`/claims/batch/${batch.id}/deductions`, {
  claim_id: String(second.id), category: 'max_limit', amount: '20.00', reason: 'تجاوز الحد الأقصى للخدمة', _csrf: desk.csrf,
});
const deds = (await db.query('SELECT * FROM claim_deductions WHERE batch_id = $1 ORDER BY id', [batch.id])).rows;
log(`3) اتحط استقطاعين: ${deds.map((d) => `${d.category} ${egp(d.amount_piasters)} (${d.status})`).join(' | ')} — HTTP ${ded1.status}/${ded2.status}`);

// 4) مقدم الخدمة يرفض الاستقطاع الطبي بسبب
await prov.req('/batches/' + batch.id);
const reject = await prov.req(`/batches/${batch.id}/deductions/${deds[0].id}/respond`, {
  action: 'reject', response: 'التقرير الطبي مرفق وفيه التشخيص وخطة العلاج كاملة', _csrf: prov.csrf,
});
log(`4) مقدم الخدمة رفض الاستقطاع الطبي — HTTP ${reject.status}`);

// 5) الكليمز تقرر: رد جزء 30 من 50 (20 إشعار خصم)
await desk.req('/claims/batch/' + batch.id);
const decide = await desk.req(`/claims/batch/${batch.id}/deductions/${deds[0].id}/decide`, {
  decision: 'partial', refund_amount: '30.00', note: 'قبلنا 30 وسيبنا 20', _csrf: desk.csrf,
});
log(`5) قرار الكليمز: رد جزء — HTTP ${decide.status}`);

// 6) الأرقام النهائية
const fin = (await db.query('SELECT * FROM claim_batches WHERE id = $1', [batch.id])).rows[0];
const finalDeds = (await db.query('SELECT * FROM claim_deductions WHERE batch_id = $1 ORDER BY id', [batch.id])).rows;
for (const d of finalDeds) {
  log(`   استقطاع ${d.category}: ${egp(d.amount_piasters)} | رد ${egp(d.refund_piasters)} | الحالة ${d.status}`);
}
log(`6) ${fin.batch_no}: إجمالي الاستقطاع ${egp(fin.final_deduction_piasters)} | إشعار خصم مطلوب ${egp(fin.notice_piasters)} | المبلغ المردود ${egp(fin.refunded_piasters)} | حالة الاستقطاعات ${fin.deduction_status}`);

const ledgerAfter = (await db.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_piasters),0)::int AS total FROM member_ledger')).rows[0];
log(`7) رصيد المشترك: قبل ${ledgerBefore.n} حركة / ${egp(ledgerBefore.total)} — بعد ${ledgerAfter.n} حركة / ${egp(ledgerAfter.total)} (مفيش أي كتابة)`);

// 7) مقدم الخدمة مابيغيرش أي حاجة تانية: المطالبة عنده للقراءة بس
const view = await prov.req('/batches/' + batch.id);
log(`8) صفحة المطالبة عند مقدم الخدمة: HTTP ${view.status} | فيها فورم رد استقطاع: ${view.text.includes('/respond')} | فيها فورم إضافة استقطاع: ${view.text.includes('deductions"')}`);
await db.end();
