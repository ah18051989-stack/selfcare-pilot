// سيرفر اختبار الحمل: بيشتغل على قاعدة الملف المحددة في LT_DB (مش قاعدة العرض)
import { openDb, migrate } from '../src/db/index.js';

const DBFILE = process.env.LT_DB || '/tmp/lt5m.db';
const PORT = Number(process.env.LT_PORT || 3999);
const db = openDb(DBFILE);
db.exec('PRAGMA cache_size = -65536;');
migrate(db);
import { q } from '../src/db/index.js';
const slow = [];
const oa = q.all, og = q.get;
q.all = (...a) => { const t = Date.now(); const r = oa(...a); const d = Date.now() - t; if (d > 300) slow.push([d, String(a[1]).replace(/\s+/g, ' ').slice(0, 160)]); return r; };
q.get = (...a) => { const t = Date.now(); const r = og(...a); const d = Date.now() - t; if (d > 300) slow.push([d, String(a[1]).replace(/\s+/g, ' ').slice(0, 160)]); return r; };
setInterval(() => { if (!slow.length) return; slow.sort((a, b) => b[0] - a[0]); console.log('SLOW ' + slow[0][0] + 'ms ' + slow[0][1]); slow.length = 0; }, 2000).unref();

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config.js');
const app = createApp({ db, config: loadConfig({ dbPath: DBFILE }) });
app.listen(PORT, '127.0.0.1', () => console.log('server ready on ' + PORT));
