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
const client = new pg.Client({ connectionString, keepAlive: true });
client.on('error', (e) => { broken = e; });

async function ensure() {
  if (broken) throw broken;
  if (!connecting) {
    connecting = client.connect()
      .then(() => client.query("SET lock_timeout = '30s'; SET idle_in_transaction_session_timeout = '120s'; SET statement_timeout = '120s'"))
      .catch((e) => { broken = e; connecting = null; throw e; });
  }
  await connecting;
}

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
  try {
    await ensure();
    const head = sql.trim().slice(0, 8).toUpperCase();
    // معاملة اتسابت مفتوحة من خطوة سابقة: بنرجّعها قبل أي DDL عشان ماتقفلش الجداول
    if (inTx && DDL.test(sql)) { await client.query('ROLLBACK'); inTx = false; }
    if (head === 'BEGIN') inTx = true;
    else if (head === 'COMMIT' || head === 'ROLLBACK') inTx = false;
    const res = await client.query(sql, params && params.length ? params : undefined);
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
