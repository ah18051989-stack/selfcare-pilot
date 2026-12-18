// عامل منفصل بيملك اتصال Postgres، وبيتنفّذ الاستعلام جوه وبيرجّع النتيجة للعملية الأساسية.
// السبب: كود التطبيق كله متزامن (زي SQLite)، فبنخلي الاستعلام متزامن من غير ما نعيد كتابة 600 سطر.
import { parentPort, workerData } from 'node:worker_threads';
import pg from 'pg';

const { connectionString, ctrlBuf, dataBuf } = workerData;
const ctrl = new Int32Array(ctrlBuf);
const data = new Uint8Array(dataBuf);
const enc = new TextEncoder();

// الأرقام تفضل أرقام (int8/numeric بترجع نص في pg افتراضيًا)، والتواريخ تفضل نص زي ما هي مخزّنة
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(1114, (v) => v);
pg.types.setTypeParser(1184, (v) => v);

// نفس أكواد أخطاء SQLite اللي كود الصفحات بيتعامل معاها
const CODE_MAP = {
  '23505': 'SQLITE_CONSTRAINT_UNIQUE',
  '23503': 'SQLITE_CONSTRAINT_FOREIGNKEY',
  '23502': 'SQLITE_CONSTRAINT_NOTNULL',
  '23514': 'SQLITE_CONSTRAINT_CHECK',
  '22001': 'SQLITE_CONSTRAINT',
  '22P02': 'SQLITE_CONSTRAINT',
  '40001': 'SQLITE_BUSY',
};

let connecting = null;
let broken = null;

function makeClient() {
  const c = new pg.Client({ connectionString, keepAlive: true });
  c.on('error', (e) => { broken = e; });
  return c;
}
let client = makeClient();

// Neon (وأي Postgres مستضاف) بيقفل الاتصالات الساكتة. من غير إعادة اتصال، أول خطأ
// بيسيب كل الاستعلامات بعد كده فاشلة لحد ما العملية تعيد التشغيل — وده اللي كان بيخلي
// صفحة "بنصحّي الداتابيز" تفضل ظاهرة مع إن العملية شغالة.
async function reset() {
  const dead = client;
  client = makeClient();
  broken = null;
  connecting = null;
  inTx = false;
  try { await dead.end(); } catch { /* الاتصال ميت أصلاً */ }
}

async function ensure() {
  if (broken) await reset();
  if (!connecting) {
    connecting = client.connect()
      .then(() => client.query("SET lock_timeout = '30s'; SET idle_in_transaction_session_timeout = '120s'; SET statement_timeout = '120s'"))
      .catch((e) => { broken = e; connecting = null; throw e; });
  }
  await connecting;
}

const looksDisconnected = (e) => {
  const msg = String((e && e.message) || '').toLowerCase();
  return ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', '08006', '08003', '08001', '57P01', '57P02', '57P03'].includes(e && e.code)
    || msg.includes('connection terminated')
    || msg.includes('connection closed')
    || msg.includes('not queryable')
    || msg.includes('client has encountered a connection error');
};

function reply(seq, obj) {
  const bytes = enc.encode(JSON.stringify(obj));
  if (bytes.length > data.length) {
    const err = enc.encode(JSON.stringify({ ok: false, error: 'نتيجة الاستعلام أكبر من المساحة المتاحة' }));
    data.set(err, 0);
    Atomics.store(ctrl, 1, err.length);
  } else {
    data.set(bytes, 0);
    Atomics.store(ctrl, 1, bytes.length);
  }
  Atomics.store(ctrl, 0, seq);
  Atomics.notify(ctrl, 0);
}

let inTx = false;
const DDL = /^\s*(TRUNCATE|DROP|ALTER|CREATE)\b/i;

parentPort.on('message', async (msg) => {
  const { seq, sql, params } = msg;
  const run = async () => {
    await ensure();
    const head = sql.trim().slice(0, 8).toUpperCase();
    // معاملة اتسابت مفتوحة من خطوة سابقة: بنرجّعها قبل أي DDL عشان ماتقفلش الجداول
    if (inTx && DDL.test(sql)) { await client.query('ROLLBACK'); inTx = false; }
    if (head === 'BEGIN') inTx = true;
    else if (head === 'COMMIT' || head === 'ROLLBACK') inTx = false;
    return client.query(sql, params && params.length ? params : undefined);
  };
  try {
    let res;
    try {
      res = await run();
    } catch (e) {
      // الاتصال مات في نص الطلب: بنوصّل من جديد ونحاول مرة واحدة قبل ما نرجّع الخطأ
      if (!looksDisconnected(e)) throw e;
      broken = e;
      await reset();
      res = await run();
    }
    reply(seq, { ok: true, rows: res.rows || [], rowCount: typeof res.rowCount === 'number' ? res.rowCount : 0 });
  } catch (e) {
    reply(seq, {
      ok: false,
      error: e.message,
      code: CODE_MAP[e.code] || e.code || '',
      constraint: e.constraint || '',
      detail: e.detail || '',
    });
  }
});

parentPort.on('close', () => { try { client.end(); } catch { /* ignore */ } process.exit(0); });
