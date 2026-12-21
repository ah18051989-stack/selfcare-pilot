import pg from 'pg'; import fs from 'node:fs';
const c = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt','utf8').trim(), ssl: { rejectUnauthorized: false } });
await c.connect();
for (const t of ['users','providers','claims','approval_requests','policies','services']) {
  const r = await c.query(`SELECT COUNT(*) c FROM ${t}`); console.log(t, r.rows[0].c);
}
await c.end();
