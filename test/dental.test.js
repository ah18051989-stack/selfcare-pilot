// الأسنان: كل إجراء مربوط بسن بترقيم FDI، والسن مايتعالجش مرتين (طلبًا وتنفيذًا)
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, q } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { FDI_TEETH, toothConflict, toothChart } from '../src/lib/dental.js';

const PASSWORD = 'Pilot@12345';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD, providerPassword: 'Provider@2026' });
  const app = createApp({ db, config: { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { db, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

class Client {
  constructor(base) { this.base = base; this.cookies = new Map(); this.csrf = ''; }
  async raw(path, { method = 'GET', form } = {}) {
    const headers = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) { body = new URLSearchParams(form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(this.base + path, { method, headers, body, redirect: 'manual' });
    for (const c of (res.headers.getSetCookie?.() || [])) {
      const pair = c.split(';')[0]; const i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  get(path) { return this.raw(path); }
  post(path, form = {}) { return this.raw(path, { method: 'POST', form: { _csrf: this.csrf, ...form } }); }
  async login(email, password = PASSWORD) {
    await this.get('/login');
    const res = await this.post('/login', { email, password });
    if (res.location) await this.get(res.location);
    return res;
  }
  actAs(id) { this.cookies.set('sc_act_as', String(id)); }
}

const dayIso = () => new Date().toISOString().slice(0, 10);

test('a dental procedure needs a tooth, and the same tooth cannot be treated twice', async () => {
  const app = await boot();
  try {
    assert.equal(FDI_TEETH.length, 32);
    const member = q.get(app.db, "SELECT * FROM users WHERE email = 'member@demo.local'");
    const fill = q.get(app.db, "SELECT * FROM services WHERE code = 'DENT-FILL'");
    const ext = q.get(app.db, "SELECT * FROM services WHERE code = 'DENT-EXT'");
    assert.equal(Number(fill.requires_tooth), 1, 'dental services are flagged');

    const doc = new Client(app.base);
    await doc.login('doctor.ortho@demo.local', 'Provider@2026');

    const openEncounter = (serviceIds, tooth) => doc.post('/visits', {
      member_id: String(member.id), visit_date: dayIso(), complaint: 'ألم سن', diagnosis_code: 'K02.9',
      diagnosis: 'تسوس', plan: 'حشو', service_ids: serviceIds, ...(tooth ? { tooth_fdi: String(tooth) } : {}),
    });

    // بدون سن → مرفوض
    const noTooth = await openEncounter([String(fill.id)]);
    assert.equal(noTooth.status, 400, 'a dental procedure without a tooth is refused');

    // بسن → مقبول وبيتسجل على السن
    const withTooth = await openEncounter([String(fill.id)], 36);
    assert.ok([302, 303].includes(withTooth.status), `dental encounter created (${withTooth.status})`);
    const tooth = q.get(app.db, 'SELECT * FROM tooth_procedures WHERE member_id = ? AND tooth_fdi = 36', member.id);
    assert.ok(tooth, 'the procedure is recorded on tooth 36');
    assert.equal(tooth.procedure_code, 'FILL');

    // نفس السن بإجراء تاني وهو شغّال → مرفوض
    const second = await openEncounter([String(ext.id)], 36);
    assert.equal(second.status, 400, 'a second procedure on a tooth with an active one is refused');

    // سن تاني → مقبول
    const other = await openEncounter([String(ext.id)], 37);
    assert.ok([302, 303].includes(other.status), 'another tooth is fine');

    // الخلع لما يتنفّذ ويخلص، السن يتقفل
    const extRequest = q.get(app.db, `SELECT ar.* FROM approval_requests ar
      JOIN tooth_procedures tp ON tp.approval_request_id = ar.id
      WHERE tp.tooth_fdi = 37 AND tp.member_id = ? ORDER BY ar.id DESC LIMIT 1`, member.id);
    const doctorProvider = q.get(app.db, "SELECT * FROM providers WHERE name LIKE 'Dr. Ahmed%' LIMIT 1");
    const prov = new Client(app.base);
    await prov.login('admin@demo.local');
    prov.actAs(doctorProvider.id);
    await prov.post(`/perform/${extRequest.id}/receive`, {});
    // المشترك أكد استلام الخدمة قبل ما مقدم الخدمة يقفلها
    q.run(app.db, "UPDATE approval_requests SET member_confirmed_at = ?, member_confirmed_by = ? WHERE id = ?",
      new Date().toISOString(), extRequest.member_id, extRequest.id);
    const delivered = await prov.post(`/perform/${extRequest.id}/deliver`, {});
    assert.ok([302, 303].includes(delivered.status));
    const done = q.get(app.db, "SELECT * FROM tooth_procedures WHERE member_id = ? AND tooth_fdi = 37", member.id);
    assert.equal(done.status, 'completed', 'delivery completes the tooth procedure');

    // بعد الخلع: أي إجراء على نفس السن مرفوض
    const afterExtraction = await openEncounter([String(fill.id)], 37);
    assert.equal(afterExtraction.status, 400, 'an extracted tooth cannot be treated again');
    const conflict = toothConflict(app.db, member.id, 37, 'FILL');
    assert.equal(conflict.reason, 'extracted');

    // خريطة الأسنان بتوضح الحالة
    const chart = toothChart(app.db, member.id);
    const t36 = chart.find((t) => t.fdi === 36);
    const t37 = chart.find((t) => t.fdi === 37);
    assert.equal(t36.state, 'in_progress');
    assert.equal(t37.state, 'extracted');
    assert.equal(chart.find((t) => t.fdi === 11).state, 'healthy');
  } finally {
    await app.close();
  }
});
