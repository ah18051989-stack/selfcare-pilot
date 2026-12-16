import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.error('هذه النسخة تحتاج Node.js 22.5 أو أحدث (وحدة node:sqlite). النسخة الحالية: ' + process.version);
  process.exit(1);
}

export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export function migrate(db) {
  const schema = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');
  db.exec(schema);
}

export function isEmpty(db) {
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  return !row || Number(row.c) === 0;
}

export const q = {
  all: (db, sql, ...params) => db.prepare(sql).all(...params),
  get: (db, sql, ...params) => db.prepare(sql).get(...params),
  run: (db, sql, ...params) => {
    const r = db.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  },
};

// معاملة بسيطة: لو حصل خطأ بنرجّع كل حاجة زي ما كانت
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}
