// إثبات حي: المطالبة بتتسعّر على سعر التعاقد، فالخصم بيطلع بفرق حقيقي لما المقدم يفوتر أعلى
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
      return { status: res.status, text };
    },
    async login(email, password) { await this.req('/login'); return this.req('/login', 'POST', { email, password, _csrf: this.csrf }); },
  };
};
const egp = (p) => (Number(p || 0) / 100).toFixed(2);
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

// مطالبة مفتوحة بلا دفعة، خدمتها لها سعر تعاقد
const claim = (await db.query(`SELECT c.id, c.claim_no, c.status, s.contract_price_piasters, s.name
  FROM claims c JOIN services s ON s.id = c.service_id
  WHERE c.batch_id IS NULL AND c.status = 'received' AND c.paid_piasters = 0
    AND s.contract_price_piasters > 0 ORDER BY c.id LIMIT 1`)).rows[0];
if (!claim) { console.log('مفيش مطالبة مفتوحة للتجربة'); process.exit(0); }
console.log(`المطالبة ${claim.claim_no} (${claim.name}) — سعر التعاقد ${egp(claim.contract_price_piasters)}`);

const desk = mk();
await desk.login('claims@demo.local', 'Pilot@12345');
await desk.req('/claims/' + claim.id);
const invoiced = Math.round(Number(claim.contract_price_piasters) * 1.2); // المقدم فوتر 20% فوق التعاقد
const r = await desk.req(`/claims/${claim.id}/calculate`, 'POST',
  { invoice_no: 'INV-PRICE-TEST', invoice_amount: (invoiced / 100).toFixed(2), _csrf: desk.csrf });
const after = (await db.query('SELECT invoice_amount_piasters, billable_piasters, discount_piasters, admin_fee_piasters, patient_share_piasters, net_payable_piasters FROM claims WHERE id = $1', [claim.id])).rows[0];
console.log(`التسعير: HTTP ${r.status}`);
console.log(`فاتورة ${egp(after.invoice_amount_piasters)} → محتسب ${egp(after.billable_piasters)} · خصم تعاقد ${egp(after.discount_piasters)} · مصاريف ${egp(after.admin_fee_piasters)} · تحمّل ${egp(after.patient_share_piasters)} · صافي ${egp(after.net_payable_piasters)}`);

// المرفوض خارج أرقام مقدم الخدمة
const prov = (await db.query("SELECT provider_id FROM claims WHERE id = $1", [claim.id])).rows[0].provider_id;
const withRejected = (await db.query("SELECT COALESCE(SUM(net_payable_piasters),0)::int AS s FROM claims WHERE provider_id = $1", [prov])).rows[0].s;
const withoutRejected = (await db.query("SELECT COALESCE(SUM(net_payable_piasters),0)::int AS s FROM claims WHERE provider_id = $1 AND status <> 'rejected'", [prov])).rows[0].s;
console.log(`أرقام المقدم: مع المرفوض ${egp(withRejected)} · بدون المرفوض ${egp(withoutRejected)}`);
await db.end();
