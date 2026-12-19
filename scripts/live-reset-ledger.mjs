import { Client } from 'pg';
import fs from 'fs';

const url = fs.readFileSync('/tmp/dburl.txt', 'utf8').trim();
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const m = (await c.query("SELECT id FROM users WHERE email = 'member@demo.local'")).rows[0].id;
await c.query('DELETE FROM price_adjustments WHERE approval_request_id IN (SELECT id FROM approval_requests WHERE member_id = $1)', [m]);
await c.query('DELETE FROM member_ledger WHERE member_id = $1', [m]);
const b = await c.query('SELECT COALESCE(SUM(amount_piasters),0) AS held FROM member_ledger WHERE member_id = $1', [m]);
console.log('balance reset to', b.rows[0].held);
await c.end();
