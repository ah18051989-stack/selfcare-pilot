import fs from 'node:fs';
import pg from 'pg';

const url = fs.readFileSync('/tmp/pg_url.txt', 'utf8').trim().replace('&channel_binding=require', '');
const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await client.connect();

const { rows } = await client.query(`
  SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
const tables = rows.map((r) => r.tablename).filter((t) => t !== 'schema_meta');
if (!tables.length) { console.log('no tables'); process.exit(0); }
console.log('truncating', tables.length, 'tables');
await client.query(`TRUNCATE TABLE ${tables.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
const counts = await client.query(`SELECT count(*)::int AS n FROM users`);
console.log('users after truncate:', counts.rows[0].n);
await client.end();
