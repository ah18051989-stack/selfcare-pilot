import { Client } from 'pg';
import fs from 'fs';

const c = new Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await c.connect();
const r = await c.query(`SELECT ar.id, ar.request_no, ar.status, ar.received_at, ar.delivered_at,
                                s.name AS service, p.id AS provider_id, p.type, p.name AS provider
                         FROM approval_requests ar
                         JOIN services s ON s.id = ar.service_id
                         JOIN providers p ON p.id = ar.provider_id
                         WHERE ar.request_no = 'REQ-2026-0045'`);
console.log(JSON.stringify(r.rows, null, 1));
await c.end();
