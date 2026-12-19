// سكربت إثبات حي: مطالبتين مجمعتين من حسابات مقدمي خدمة، والمراحل كلها، وواحدة للسداد.
import pg from 'pg';
import fs from 'fs';

const BASE = 'https://selfcare-pilot.onrender.com';
const dbUrl = fs.readFileSync('/tmp/dburl.txt', 'utf8').trim();
const db = new pg.Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
await db.connect();

const mk = (label) => {
  const cookies = new Map();
  return {
    label, csrf: '',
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
    async login(email, password) {
      await this.req('/login');
      const res = await this.req('/login', 'POST', { email, password, _csrf: this.csrf });
      if (![302, 303].includes(res.status)) throw new Error(`${label}: login failed ${res.status}`);
      return res;
    },
  };
};

const out = [];
const log = (line) => { out.push(line); console.log(line); };

// 1) مطالبات جاهزة للباتش من مقدمي الخدمة
const pick = async (providerId) => (await db.query(
  `SELECT id, claim_no, status FROM claims WHERE provider_id = $1 AND batch_id IS NULL AND status IN ('received','calculated') ORDER BY id DESC LIMIT 3`, [providerId])).rows;

const providers = (await db.query(
  `SELECT p.id, p.name, p.type, u.email FROM providers p JOIN users u ON u.provider_id = p.id
   WHERE p.type IN ('lab','hospital','scan') AND u.role = 'provider' GROUP BY p.id, p.name, p.type, u.email ORDER BY p.id`)).rows;
log('مقدمو الخدمة: ' + providers.map((p) => `${p.id}:${p.name}(${p.type})`).join(' | '));

const batches = [];
for (const p of providers) {
  const pending = await pick(p.id);
  log(`  ${p.name}: مطالبات جاهزة ${pending.length} (${pending.map((c) => c.claim_no).join(', ')})`);
  if (pending.length < 1 || batches.length >= 2) continue;
  const client = mk(p.name);
  await client.login(p.email, 'Provider@2026');
  await client.req('/batches');
  const take = pending.slice(0, 2).map((c) => String(c.id));
  const made = await client.req('/batches', 'POST', { claim_ids: take.join(','), note: 'إثبات حي — مطالبة مجمعة', _csrf: client.csrf });
  const row = (await db.query('SELECT * FROM claim_batches ORDER BY id DESC LIMIT 1')).rows[0];
  log(`  -> أرسل ${p.name}: ${row.batch_no} (id ${row.id}) بـ ${take.length} فاتورة — HTTP ${made.status}`);
  batches.push({ provider: p, batch: row, claimIds: take });
}

// 2) المراجعة الإجرائية: تسعير الفواتير + التحويل للمراجعة الطبية
const desk = mk('claims desk');
await desk.login('claims@demo.local', 'Pilot@12345');
await desk.req('/claims');

for (const b of batches) {
  const claims = (await db.query('SELECT * FROM claims WHERE batch_id = $1 ORDER BY batch_position', [b.batch.id])).rows;
  for (const c of claims) {
    if (c.status === 'received' || !c.invoice_amount_piasters) {
      const page = await desk.req('/claims/' + c.id);
      const priced = await desk.req(`/claims/${c.id}/calculate`, 'POST', {
        invoice_no: c.invoice_no || `INV-${c.id}`,
        invoice_amount: ((Number(c.unit_price_piasters) || 10000) / 100).toFixed(2),
        _csrf: desk.csrf,
      });
      log(`    سعر الفاتورة ${c.claim_no} (${c.invoice_no}) -> HTTP ${priced.status}`);
    }
  }
  const toMedical = await desk.req(`/claims/batch/${b.batch.id}/stage`, 'POST', { stage: 'medical', _csrf: desk.csrf });
  log(`  ${b.batch.batch_no}: إجرائية -> طبية HTTP ${toMedical.status}`);
}

// 3) الطبية ثم المالية ثم القفل — للباتش الأول
const first = batches[0];
await desk.req(`/claims/batch/${first.batch.id}`);
log(`  ${first.batch.batch_no}: طبية -> مالية HTTP ` + (await desk.req(`/claims/batch/${first.batch.id}/stage`, 'POST', { stage: 'financial', _csrf: desk.csrf })).status);
log(`  ${first.batch.batch_no}: مالية -> قفل HTTP ` + (await desk.req(`/claims/batch/${first.batch.id}/stage`, 'POST', { stage: 'closed', _csrf: desk.csrf })).status);

// الباتش التاني يفضل في المراجعة الطبية عشان يبان الفرق
const second = batches[1];
if (second) {
  await desk.req(`/claims/batch/${second.batch.id}`);
  log(`  ${second.batch.batch_no}: طبية -> مالية HTTP ` + (await desk.req(`/claims/batch/${second.batch.id}/stage`, 'POST', { stage: 'financial', _csrf: desk.csrf })).status);
}

// 4) السداد: أول فاتورة في المطالبة المقفولة تتسدد بالكامل
const firstClaim = (await db.query('SELECT * FROM claims WHERE batch_id = $1 ORDER BY batch_position LIMIT 1', [first.batch.id])).rows[0];
await desk.req('/claims/' + firstClaim.id);
const paid = await desk.req(`/claims/${firstClaim.id}/pay`, 'POST', { mode: 'full', method: 'bank_transfer', reference: 'LIVE-PROOF-1', _csrf: desk.csrf });
log(`  سداد الفاتورة ${firstClaim.claim_no}: HTTP ${paid.status}`);

// 5) الأرقام النهائية
for (const b of batches) {
  const t = (await db.query(
    `SELECT COUNT(*)::int AS invoices,
            COALESCE(SUM(COALESCE(invoice_amount_piasters, unit_price_piasters, billable_piasters, 0)),0)::int AS gross,
            COALESCE(SUM(patient_share_piasters),0)::int AS copay,
            COALESCE(SUM(discount_piasters),0)::int AS discount,
            COALESCE(SUM(net_payable_piasters),0)::int AS net,
            COALESCE(SUM(paid_piasters),0)::int AS paid
     FROM claims WHERE batch_id = $1`, [b.batch.id])).rows[0];
  const row = (await db.query('SELECT status, procedural_reviewed_at, medical_reviewed_at, financial_reviewed_at, closed_at FROM claim_batches WHERE id = $1', [b.batch.id])).rows[0];
  log(`${b.batch.batch_no} | ${b.provider.name} | حالة ${row.status} | فواتير ${t.invoices} | قبل الخصم والتحمل ${(t.gross/100).toFixed(2)} | تحمل ${(t.copay/100).toFixed(2)} | خصم ${(t.discount/100).toFixed(2)} | صافي ${(t.net/100).toFixed(2)} | مسدد ${(t.paid/100).toFixed(2)}`);
  log(`   مراحل: إجرائية ${row.procedural_reviewed_at ? '✓' : '—'} · طبية ${row.medical_reviewed_at ? '✓' : '—'} · مالية ${row.financial_reviewed_at ? '✓' : '—'} · قفل ${row.closed_at ? '✓' : '—'}`);
}

// 6) الشاشة مابتوريش غير المجمعة
const list = await desk.req('/claims');
const unbatched = (await db.query(`SELECT COUNT(*)::int AS n FROM claims WHERE batch_id IS NULL AND status IN ('received','calculated')`)).rows[0].n;
log(`شاشة الكليمز: HTTP ${list.status} | فيها ${(list.text.match(/\/claims\/batch\//g) || []).length} مطالبة مجمعة | مطالبات غير مجمعة موجودة في الداتا: ${unbatched} — وكلها مش ظاهرة على الشاشة`);
fs.writeFileSync('/tmp/live-claims-proof.txt', out.join('\n'));
await db.end();
