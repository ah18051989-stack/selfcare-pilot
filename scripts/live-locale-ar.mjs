import pg from 'pg';
import fs from 'fs';
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt','utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
const before = (await db.query("SELECT locale, COUNT(*)::int AS n FROM users GROUP BY locale")).rows;
const upd = await db.query("UPDATE users SET locale = 'ar' WHERE locale <> 'ar'");
const after = (await db.query("SELECT locale, COUNT(*)::int AS n FROM users GROUP BY locale")).rows;
console.log('قبل:', before, '| اتعدل:', upd.rowCount, '| بعد:', after);
await db.end();
