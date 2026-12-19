// إكمال الإثبات: مطالبات مجمعة إضافية من مقدمي خدمة تانيين، وكل واحدة على مرحلة مختلفة.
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

const accounts = (await db.query(
  `SELECT p.id, p.name, p.type, u.email FROM providers p JOIN users u ON u.provider_id = p.id
   WHERE u.role = 'provider' AND p.type IN ('lab','hospital','scan') ORDER BY p.id`)).rows;
console.log('حسابات مقدمي الخدمة:', accounts.map((a) => `${a.name}(${a.type}) ${a.email}`).join(' | '));

const made = [];
for (const acc of accounts) {
  const pending = (await db.query(
    `SELECT id, claim_no, unit_price_piasters FROM claims WHERE provider_id = $1 AND batch_id IS NULL AND status IN ('received','calculated') ORDER BY id DESC LIMIT 2`, [acc.id])).rows;
  if (!pending.length) { console.log(`  ${acc.name}: مفيش مطالبات جاهزة`); continue; }
  const c = mk();
  const login = await c.login(acc.email, 'Provider@2026');
  if (![302, 303].includes(login.status)) { console.log(`  ${acc.name}: الدخول فشل ${login.status}`); continue; }
  await c.req('/batches');
  const res = await c.req('/batches', 'POST', { claim_ids: pending.map((p) => String(p.id)).join(','), note: 'إثبات حي — مطالبة مجمعة', _csrf: c.csrf });
  const batch = (await db.query('SELECT * FROM claim_batches ORDER BY id DESC LIMIT 1')).rows[0];
  console.log(`  ${acc.name}: أرسل ${batch.batch_no} (${pending.length} فاتورة) HTTP ${res.status}`);
  made.push({ acc, batch, claims: pending });
}

// تسعير الفواتير في كل باتش جديد (المراجعة الإجرائية)
const desk = mk();
await desk.login('claims@demo.local', 'Pilot@12345');
await desk.req('/claims');
for (const m of made) {
  for (const cl of m.claims) {
    await desk.req('/claims/' + cl.id);
    const r = await desk.req(`/claims/${cl.id}/calculate`, 'POST', {
      invoice_no: `INV-${cl.claim_no}`, invoice_amount: ((Number(cl.unit_price_piasters) || 10000) / 100).toFixed(2), _csrf: desk.csrf,
    });
    console.log(`    تسعير ${cl.claim_no} -> ${r.status}`);
  }
}

// توزيع المراحل: الأولى تفضل إجرائية، التانية طبية، التالتة مالية
const stages = ['medical', 'financial'];
for (let i = 0; i < made.length; i++) {
  const m = made[i];
  await desk.req(`/claims/batch/${m.batch.id}`);
  const steps = i === 0 ? ['medical'] : i === 1 ? ['medical', 'financial'] : ['medical', 'financial'];
  for (const st of steps) {
    const r = await desk.req(`/claims/batch/${m.batch.id}/stage`, 'POST', { stage: st, _csrf: desk.csrf });
    console.log(`  ${m.batch.batch_no}: -> ${st} HTTP ${r.status}`);
  }
}

const rows = (await db.query(
  `SELECT cb.batch_no, p.name AS provider, cb.status,
          (SELECT COUNT(*)::int FROM claims c WHERE c.batch_id = cb.id) AS invoices,
          (SELECT COALESCE(SUM(COALESCE(invoice_amount_piasters, unit_price_piasters, billable_piasters,0)),0)::int FROM claims c WHERE c.batch_id = cb.id) AS gross,
          (SELECT COALESCE(SUM(patient_share_piasters),0)::int FROM claims c WHERE c.batch_id = cb.id) AS copay,
          (SELECT COALESCE(SUM(discount_piasters),0)::int FROM claims c WHERE c.batch_id = cb.id) AS discount,
          (SELECT COALESCE(SUM(net_payable_piasters),0)::int FROM claims c WHERE c.batch_id = cb.id) AS net,
          (SELECT COALESCE(SUM(paid_piasters),0)::int FROM claims c WHERE c.batch_id = cb.id) AS paid
   FROM claim_batches cb JOIN providers p ON p.id = cb.provider_id
   WHERE cb.period_year IS NULL ORDER BY cb.id DESC LIMIT 8`)).rows;
for (const r of rows) {
  console.log(`${r.batch_no} | ${r.provider} | ${r.status} | فواتير ${r.invoices} | قبل الخصم ${(r.gross / 100).toFixed(2)} | تحمل ${(r.copay / 100).toFixed(2)} | خصم ${(r.discount / 100).toFixed(2)} | صافي ${(r.net / 100).toFixed(2)} | مسدد ${(r.paid / 100).toFixed(2)}`);
}
await db.end();
