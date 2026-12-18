import { openDb, migrate, q } from './src/db/index.js';
const db = openDb('live', { driver: 'pg', databaseUrl: process.env.DATABASE_URL, reset: false });
try { migrate(db); console.log('MIGRATED OK'); }
catch (e) { console.log('MIGRATE ERROR:', String(e.message).slice(0, 300)); }
try { console.log('users', q.get(db, 'SELECT COUNT(*) AS n FROM users').n); } catch(e){ console.log('users missing'); }
