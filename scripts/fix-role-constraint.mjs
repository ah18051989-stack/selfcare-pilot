import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(1); }
const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await client.connect();
await client.query('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;');
await client.query("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','approvals','claims','member','provider','policy_owner'));");
const r = await client.query("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'users_role_check'");
console.log(JSON.stringify(r.rows));
await client.end();
