// واجهة متزامنة لـPostgres فوق عامل منفصل (worker + Atomics).
// كل استعلام بيرجع نتيجة فورًا زي SQLite، فكود الصفحات مش محتاج await.
import { Worker } from 'node:worker_threads';

const DATA_BYTES = 16 * 1024 * 1024; // 16MB لأكبر نتيجة استعلام
const QUERY_TIMEOUT_MS = 60000;

export function openPgSync(connectionString) {
  const ctrlBuf = new SharedArrayBuffer(16);
  const dataBuf = new SharedArrayBuffer(DATA_BYTES);
  const ctrl = new Int32Array(ctrlBuf);
  const data = new Uint8Array(dataBuf);
  const dec = new TextDecoder();
  const worker = new Worker(new URL('./pg-worker.mjs', import.meta.url), {
    workerData: { connectionString, ctrlBuf, dataBuf },
  });
  worker.on('error', () => { /* الأخطاء بترجع من الاستعلام نفسه */ });
  let seq = 0;
  let closed = false;

  const query = (sql, params = []) => {
    if (closed) throw new Error('الاتصال بقاعدة البيانات اتقفل');
    const my = ++seq;
    worker.postMessage({ seq: my, sql, params });
    const state = Atomics.wait(ctrl, 0, 0, QUERY_TIMEOUT_MS);
    if (state === 'timed-out') throw new Error('انتهت مهلة استعلام قاعدة البيانات');
    const len = Atomics.load(ctrl, 1);
    Atomics.store(ctrl, 0, 0);
    const out = JSON.parse(dec.decode(data.subarray(0, len)));
    if (!out.ok) {
      const err = new Error(out.error);
      err.code = out.code;
      err.constraint = out.constraint;
      err.detail = out.detail;
      throw err;
    }
    return out;
  };

  return {
    driver: 'pg',
    query,
    exec(sql) { query(sql, []); },
    close() {
      if (closed) return;
      closed = true;
      try { worker.terminate(); } catch { /* ignore */ }
    },
  };
}
