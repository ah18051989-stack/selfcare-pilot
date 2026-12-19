// إثبات حي على السيرفر: تقديري محجوز على الرصيد → إغلاق بسعر أقل → استرداد الفرق،
// وطلب تاني بإغلاق أعلى من التقديري → ممنوع يقفل ويطلع طلب تعديل سعر لإدارة الموافقات.
import { Client } from 'pg';
import fs from 'fs';

const BASE = 'https://selfcare-pilot.onrender.com';
const db = new Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();

function client() {
  const jar = new Map(); let csrf = '';
  return {
    async raw(path, { method = 'GET', form } = {}) {
      const h = {}; if (jar.size) h.cookie = [...jar].map(([k, v]) => k + '=' + v).join('; ');
      let body; if (form) { body = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
      const res = await fetch(BASE + path, { method, headers: h, body, redirect: 'manual' });
      for (const c of (res.headers.getSetCookie?.() || [])) { const p = c.split(';')[0]; const i = p.indexOf('='); if (i > 0) jar.set(p.slice(0, i), p.slice(i + 1)); }
      const t = await res.text(); const m = t.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1];
      return { status: res.status, location: res.headers.get('location'), text: t };
    },
    get(p) { return this.raw(p); },
    post(p, f = {}) { return this.raw(p, { method: 'POST', form: { _csrf: csrf, ...f } }); },
    async login(email, password) { await this.get('/login'); const r = await this.post('/login', { email, password }); if (r.location) await this.get(r.location); return r; },
    actAs(id) { jar.set('sc_act_as', String(id)); },
  };
}

const balanceOf = async (memberId) => Number((await db.query(
  'SELECT COALESCE(SUM(amount_piasters),0) AS held FROM member_ledger WHERE member_id = $1', [memberId])).rows[0].held);
const egp = (p) => (Number(p) / 100).toFixed(2);

const member = (await db.query("SELECT id, full_name FROM users WHERE email = 'member@demo.local'")).rows[0];
const mri = (await db.query("SELECT * FROM services WHERE code = 'RAD-MRI'")).rows[0];
const cbc = (await db.query("SELECT * FROM services WHERE code = 'LAB-CBC'")).rows[0];
const scan = (await db.query("SELECT id, name FROM providers WHERE type = 'scan' AND active = 1 LIMIT 1")).rows[0];
const lab = (await db.query("SELECT id, name FROM providers WHERE type = 'lab' AND active = 1 LIMIT 1")).rows[0];

console.log('member', member.full_name, '| balance before everything', egp(await balanceOf(member.id)));

const memberClient = client();
await memberClient.login('member@demo.local', 'Pilot@12345');

// ===== 1) طلب أشعة: السعر من التعاقد مش من التقديري اللي المستخدم كتبه =====
const made = await memberClient.post('/member/requests', {
  service_id: String(mri.id), provider_id: String(scan.id),
  medical_recommendation: 'أشعة رنين على الفقرات القطنية', estimated_amount: '1.00',
});
console.log('request created', made.status, made.location);
const req = (await db.query(`SELECT * FROM approval_requests WHERE member_id = $1 AND service_id = $2 ORDER BY id DESC LIMIT 1`,
  [member.id, mri.id])).rows[0];
console.log('typed estimate 1.00 EGP | stored price', egp(req.estimated_amount_piasters), 'EGP | member share', egp(req.patient_share_estimate_piasters), 'EGP');

const beforeClose = await balanceOf(member.id);
const entries1 = (await db.query('SELECT kind, amount_piasters FROM member_ledger WHERE approval_request_id = $1 ORDER BY id', [req.id])).rows;
console.log('balance before closing', egp(beforeClose), '| entries', entries1.map((e) => e.kind + ' ' + egp(e.amount_piasters)).join(', '));

// الموافقة الطبية الأول (مقدم الخدمة مابيقفلش طلب لسه معلق)
const desk = client();
await desk.login('approvals@demo.local', 'Pilot@12345');
const approved1 = await desk.post(`/approvals/${req.id}/decide`, { action: 'approve', reason: 'موافقة للتجربة' });
console.log('approval decision', approved1.status, (await db.query('SELECT status FROM approval_requests WHERE id = $1', [req.id])).rows[0].status);

// ===== 2) الإغلاق بسعر أقل =====
const scanUser = client();
await scanUser.login('admin@demo.local', 'Pilot@12345');
scanUser.actAs(scan.id);
await scanUser.post(`/perform/${req.id}/receive`);
const lowerEgp = egp(Number(mri.contract_price_piasters) / 2);
const delivered = await scanUser.post(`/perform/${req.id}/deliver`, { final_price: lowerEgp });
const afterClose = await balanceOf(member.id);
const closed = (await db.query('SELECT patient_share_estimate_piasters, delivered_at FROM approval_requests WHERE id = $1', [req.id])).rows[0];
const entries2 = (await db.query('SELECT kind, amount_piasters FROM member_ledger WHERE approval_request_id = $1 ORDER BY id', [req.id])).rows;
console.log('delivered', delivered.status, '| final price', lowerEgp, 'EGP | new member share', egp(closed.patient_share_estimate_piasters));
console.log('balance after closing', egp(afterClose), '| entries', entries2.map((e) => e.kind + ' ' + egp(e.amount_piasters)).join(', '));

// ===== 3) طلب تحليل: الإغلاق بسعر أعلى =====
const made2 = await memberClient.post('/member/requests', {
  service_id: String(cbc.id), provider_id: String(lab.id),
  medical_recommendation: 'صورة دم كاملة', estimated_amount: '',
});
const req2 = (await db.query(`SELECT * FROM approval_requests WHERE member_id = $1 AND service_id = $2 ORDER BY id DESC LIMIT 1`,
  [member.id, cbc.id])).rows[0];
console.log('second request', made2.status, req2.request_no, '| price', egp(req2.estimated_amount_piasters), 'EGP | share', egp(req2.patient_share_estimate_piasters), 'EGP');

const approved2 = await desk.post(`/approvals/${req2.id}/decide`, { action: 'approve', reason: 'موافقة للتجربة' });
console.log('second approval decision', approved2.status, (await db.query('SELECT status FROM approval_requests WHERE id = $1', [req2.id])).rows[0].status);

const labUser = client();
await labUser.login('admin@demo.local', 'Pilot@12345');
labUser.actAs(lab.id);
await labUser.post(`/perform/${req2.id}/receive`);
const higherEgp = egp(Number(cbc.contract_price_piasters) * 2);
const blocked = await labUser.post(`/perform/${req2.id}/deliver`, { final_price: higherEgp });
const req2After = (await db.query('SELECT delivered_at FROM approval_requests WHERE id = $1', [req2.id])).rows[0];
const adj = (await db.query('SELECT * FROM price_adjustments WHERE approval_request_id = $1 ORDER BY id DESC LIMIT 1', [req2.id])).rows[0];
console.log('closing at', higherEgp, 'EGP →', blocked.status, '| delivered_at', req2After.delivered_at);
console.log('price adjustment', adj ? { status: adj.status, old: egp(adj.old_piasters), new_price: egp(adj.new_piasters) } : 'none');

await db.end();
