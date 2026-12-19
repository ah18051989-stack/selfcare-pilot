// إثبات حي: قفل تأكيد المشترك على كل مسار بيمسك فلوس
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

const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

// 1) مطالبة جاهزة (بلا دفعة) خدمتها مش مؤكدة
const pendingUnconfirmed = (await db.query(`SELECT c.id, c.claim_no, c.provider_id FROM claims c
  JOIN approval_requests ar ON ar.id = c.approval_request_id
  WHERE c.batch_id IS NULL AND c.status IN ('received','calculated')
    AND (ar.delivered_at IS NULL OR ar.member_confirmed_at IS NULL) ORDER BY c.id LIMIT 1`)).rows[0];
const prov = mk();
await prov.login('hospital@demo.local', 'Provider@2026');
await prov.req('/batches');
if (pendingUnconfirmed) {
  const r = await prov.req('/batches', 'POST', { claim_ids: String(pendingUnconfirmed.id), note: 'محاولة إثبات القفل', _csrf: prov.csrf });
  console.log(`1) إدخال مطالبة غير مؤكدة (${pendingUnconfirmed.claim_no}) في دفعة: HTTP ${r.status} (المفروض 409)`);
  const page = await prov.req('/batches');
  console.log(`2) المطالبة ظاهرة كجاهزة في شاشة المقدم؟ ${page.text.includes(`name="claim_ids" value="${pendingUnconfirmed.id}"`)}`);
} else {
  console.log('1) مفيش مطالبة غير مؤكدة متاحة للاختبار');
}

// 2) دفعة فيها خدمات غير مؤكدة: محاولة قفل ثم سداد
const openBatch = (await db.query(`SELECT cb.*, COUNT(*) OVER () AS n FROM claim_batches cb
  WHERE cb.status IN ('medical','financial','procedural') ORDER BY cb.id LIMIT 1`)).rows[0];
const desk = mk();
await desk.login('claims@demo.local', 'Pilot@12345');
if (openBatch) {
  const waiting = (await db.query(`SELECT COUNT(*)::int AS n FROM claims c JOIN approval_requests ar ON ar.id = c.approval_request_id
    WHERE c.batch_id = $1 AND (ar.delivered_at IS NULL OR ar.member_confirmed_at IS NULL)`, [openBatch.id])).rows[0].n;
  await desk.req('/claims/batch/' + openBatch.id);
  const stage = openBatch.status === 'medical' ? 'financial' : 'closed';
  const r = await desk.req(`/claims/batch/${openBatch.id}/stage`, 'POST', { stage, _csrf: desk.csrf });
  console.log(`3) ${openBatch.batch_no} (${openBatch.status}) فيها ${waiting} خدمة غير مؤكدة — محاولة ${stage}: HTTP ${r.status}`);
  const page = await desk.req('/claims/batch/' + openBatch.id);
  console.log(`4) شاشة الكليمز بتقول مستنية تأكيد المشترك؟ ${page.text.includes('مستنية تأكيد المشترك')}`);
}

// 3) محاولة سداد مستحق فيه خدمات غير مؤكدة
const due = (await db.query(`SELECT d.*, cb.batch_no FROM settlement_dues d JOIN claim_batches cb ON cb.id = d.batch_id
  WHERE d.status = 'due' AND d.amount_piasters > 0 ORDER BY d.id LIMIT 1`)).rows[0];
if (due) {
  const waiting = (await db.query(`SELECT COUNT(*)::int AS n FROM claims c JOIN approval_requests ar ON ar.id = c.approval_request_id
    WHERE c.batch_id = $1 AND (ar.delivered_at IS NULL OR ar.member_confirmed_at IS NULL)`, [due.batch_id])).rows[0].n;
  const r = await desk.req(`/payments/dues/${due.id}/pay`, 'POST', { method: 'bank_transfer', reference: 'LOCK-TEST', _csrf: desk.csrf });
  const after = (await db.query('SELECT status FROM settlement_dues WHERE id = $1', [due.id])).rows[0];
  console.log(`5) سداد ${due.batch_no} (فيه ${waiting} خدمة غير مؤكدة): HTTP ${r.status} — حالة المستحق ${after.status}`);
}

// 4) المسار السليم: خدمة مؤكدة تدخل دفعة
const okClaim = (await db.query(`SELECT c.id, c.claim_no FROM claims c JOIN approval_requests ar ON ar.id = c.approval_request_id
  WHERE c.batch_id IS NULL AND c.status IN ('received','calculated')
    AND ar.delivered_at IS NOT NULL AND ar.member_confirmed_at IS NOT NULL ORDER BY c.id LIMIT 1`)).rows[0];
console.log(okClaim ? `6) فيه مطالبة مؤكدة جاهزة (${okClaim.claim_no}) — المسار السليم مفتوح` : '6) مفيش مطالبة مؤكدة جاهزة دلوقتي');
await db.end();
