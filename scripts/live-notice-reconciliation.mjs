// إثبات حي: إشعار خصم بيصدره المقدم كمستند + التسوية السنوية على جانب الشبكة
import pg from 'pg';
import fs from 'fs';

const BASE = 'https://selfcare-pilot.onrender.com';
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
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

// 1) المقدم بيصدر إشعار خصم
const prov = mk();
const pl = await prov.login('hospital@demo.local', 'Provider@2026');
const batch = (await db.query(`SELECT cb.* FROM claim_batches cb JOIN users u ON u.provider_id = cb.provider_id
                               WHERE u.email = 'hospital@demo.local' AND cb.period_year IS NULL ORDER BY cb.id DESC LIMIT 1`)).rows[0];
await prov.req('/batches/' + batch.id);
const issued = await prov.req(`/batches/${batch.id}/deduction-notices`, 'POST',
  { category: 'medical', amount: '125.00', reason: 'خدمة مش مطابقة للتقرير الطبي المرفق', _csrf: prov.csrf });
console.log(`1) إصدار إشعار خصم على ${batch.batch_no}: HTTP ${issued.status} -> ${issued.location}`);
const docUrl = issued.location || '';
const doc = await prov.req(docUrl);
const dn = (await db.query('SELECT * FROM deduction_notices ORDER BY id DESC LIMIT 1')).rows[0];
console.log(`2) المستند ${dn.notice_no}: HTTP ${doc.status} — فيه المبلغ؟ ${doc.text.includes(egp(dn.amount_piasters))} — فيه السبب؟ ${doc.text.includes('مطابقة')}`);
console.log(`3) المقدم شايف الإشعار في شاشة المطالبة: ${(await prov.req('/batches/' + batch.id)).text.includes(dn.notice_no)}`);

// 2) الكليمز شايفة الإشعار
const desk = mk();
const dl = await desk.login('claims@demo.local', 'Pilot@12345');
const claimsView = await desk.req('/claims/batch/' + batch.id);
console.log(`4) الكليمز شايفة الإشعار ${dn.notice_no}: ${claimsView.text.includes(dn.notice_no)} (HTTP ${claimsView.status})`);

// 3) التسوية السنوية على جانب الشبكة
const admin = mk();
const al = await admin.login('admin@demo.local', 'Pilot@12345');
const year = 2026;
const providerId = batch.provider_id;
const list = await admin.req('/reconciliations');
console.log(`5) شاشة التسويات: HTTP ${list.status}`);
const created = await admin.req('/reconciliations', 'POST', { provider_id: String(providerId), year: String(year), note: 'تسوية إثبات', _csrf: admin.csrf });
console.log(`6) إنشاء تسوية ${year}: HTTP ${created.status} -> ${created.location}`);
const row = (await db.query('SELECT * FROM provider_reconciliations ORDER BY id DESC LIMIT 1')).rows[0];
console.log(`   أرقامها: إجمالي ${egp(row.gross_piasters)} · صافي ${egp(row.net_piasters)} · مستحق ${egp(row.payable_piasters)} · مسدد ${egp(row.paid_piasters)} · استقطاعات ${egp(row.deductions_piasters)} · الرصيد ${egp(row.balance_piasters)} · مطالبات ${row.claims_count}`);
const detail = await admin.req('/reconciliations/' + row.id);
console.log(`7) صفحة التسوية: HTTP ${detail.status} — فيها الرصيد؟ ${detail.text.includes(egp(row.balance_piasters))}`);
const again = await admin.req('/reconciliations', 'POST', { provider_id: String(providerId), year: String(year), _csrf: admin.csrf });
console.log(`8) محاولة تسوية تانية لنفس المقدم ونفس السنة: HTTP ${again.status} (المفروض 409)`);
const closed = await admin.req(`/reconciliations/${row.id}/close`, 'POST', { _csrf: admin.csrf });
const after = (await db.query('SELECT status, closed_at FROM provider_reconciliations WHERE id = $1', [row.id])).rows[0];
console.log(`9) قفل التسوية: HTTP ${closed.status} — الحالة ${after.status}`);
const zero = (await db.query("SELECT COUNT(*) AS n FROM settlement_dues WHERE status = 'due' AND amount_piasters = 0")).rows[0];
console.log(`10) مستحقات مفتوحة بقيمة صفر: ${zero.n}`);
await db.end();
