// إثبات حي: أرقام المستحقات واحدة على الشاشات، والاستقطاع المؤكد بيقلل الصافي في التسوية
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

// 1) الاستقطاع المؤكد داخل التسوية
const batch = (await db.query(`SELECT cb.*, p.name AS provider_name FROM claim_batches cb JOIN providers p ON p.id = cb.provider_id
  WHERE cb.id IN (SELECT DISTINCT batch_id FROM claim_deductions) ORDER BY cb.id LIMIT 1`)).rows[0];
if (batch) {
  const ded = (await db.query(`SELECT COALESCE(SUM(CASE WHEN status='upheld' THEN amount_piasters
      WHEN status='partially_refunded' THEN amount_piasters - COALESCE(refund_piasters,0) ELSE 0 END),0)::int AS s
    FROM claim_deductions WHERE batch_id = $1`, [batch.id])).rows[0].s;
  const claims = (await db.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(net_payable_piasters),0)::int AS net FROM claims WHERE batch_id = $1', [batch.id])).rows[0];
  console.log(`${batch.batch_no} (${batch.provider_name}): استقطاع مؤكد ${egp(ded)} · صافي المطالبات في التسوية ${egp(claims.net)} على ${claims.n} مطالبة`);
}

// 2) نفس أرقام المستحقات على شاشتين
const prov = (await db.query("SELECT id, name FROM providers WHERE type = 'hospital' ORDER BY id LIMIT 1")).rows[0];
const desk = mk();
await desk.login('claims@demo.local', 'Pilot@12345');
const settlement = await desk.req('/settlement');
const payments = await desk.req('/payments');
const balance = (await db.query(`SELECT COALESCE(SUM(net_payable_piasters),0)::int AS net, COALESCE(SUM(paid_piasters),0)::int AS paid
  FROM claims WHERE provider_id = $1 AND status <> 'rejected'`, [prov.id])).rows[0];
const ded = (await db.query(`SELECT COALESCE(SUM(CASE WHEN status='upheld' THEN amount_piasters
    WHEN status='partially_refunded' THEN amount_piasters - COALESCE(refund_piasters,0) ELSE 0 END),0)::int AS s
  FROM claim_deductions WHERE provider_id = $1`, [prov.id])).rows[0].s;
const expected = Number(balance.net) - Number(ded) - Number(balance.paid);
console.log(`المقدم ${prov.name}: صافي ${egp(balance.net)} − استقطاع ${egp(ded)} − مسدد ${egp(balance.paid)} = رصيد ${egp(expected)}`);
console.log(`الشاشتين فتحوا: settlement ${settlement.status} · payments ${payments.status}`);
const fmt = (v) => (Number(v)/100).toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2});
console.log(`الرقم ${fmt(expected)} — ظاهر في التسوية: ${settlement.text.includes(fmt(expected))} · في السداد: ${payments.text.includes(fmt(expected))}`);
await db.end();
