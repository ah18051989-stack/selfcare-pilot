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

const tableSql = (db, name) => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return row && row.sql ? String(row.sql) : '';
};

const tableColumns = (db, name) => db.prepare(`PRAGMA table_info(${name})`).all().map((c) => String(c.name));

// نستخرج تعريف الجدول من schema.sql (نسخة واحدة من الحقيقة، بدون تكرار)
function extractDdl(schema, table) {
  const marker = `CREATE TABLE IF NOT EXISTS ${table} (`;
  const start = schema.indexOf(marker);
  if (start < 0) throw new Error(`مفيش تعريف للجدول ${table} في schema.sql`);
  const end = schema.indexOf('\n);', start);
  if (end < 0) throw new Error(`تعريف الجدول ${table} مش مكتمل في schema.sql`);
  return schema.slice(start, end + 3).replace(marker, `CREATE TABLE ${table}__new (`);
}

// ترقية جدول قديم لشكل جديد (SQLite مش بتسمح بتعديل CHECK)، مع الحفاظ على البيانات
function upgradeTable(db, schema, table, needle, { stripSelfFk = false } = {}) {
  const current = tableSql(db, table);
  if (!current || current.includes(needle)) return false;
  let ddl = extractDdl(schema, table);
  if (stripSelfFk) ddl = ddl.replace(new RegExp(`REFERENCES ${table}\\(id\\)`, 'g'), '');
  const oldCols = new Set(tableColumns(db, table));
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(ddl);
    const cols = tableColumns(db, `${table}__new`).filter((c) => oldCols.has(c));
    if (cols.length) {
      const list = cols.join(',');
      db.exec(`INSERT INTO ${table}__new (${list}) SELECT ${list} FROM ${table}`);
    }
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}__new RENAME TO ${table}`);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  return true;
}

function addColumn(db, table, column, definition) {
  const cols = tableColumns(db, table);
  if (!cols.length || cols.includes(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

export function migrate(db) {
  const schema = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');
  // 1) الجداول بس الأول: الفهارس بتشاور على أعمدة جديدة، ومينفعش تتعمل قبل الترقية
  db.exec(schema.replace(/^CREATE INDEX[^;]*;/gm, ''));
  // ترقية قواعد البيانات القديمة (اللي اتعملت قبل أدوار مقدمي الخدمة وقوائم الأسعار)
  upgradeTable(db, schema, 'users', "'provider'");
  upgradeTable(db, schema, 'providers', "'doctor'", { stripSelfFk: true });
  addColumn(db, 'users', 'provider_id', 'INTEGER');
  addColumn(db, 'providers', 'parent_id', 'INTEGER');
  addColumn(db, 'providers', 'specialty', 'TEXT');
  addColumn(db, 'providers', 'phone', 'TEXT');
  addColumn(db, 'providers', 'created_at', 'TEXT');
  addColumn(db, 'approval_requests', 'unit_price_piasters', 'INTEGER');
  addColumn(db, 'approval_requests', 'created_by', 'INTEGER');
  addColumn(db, 'approval_requests', 'pre_auth_id', 'INTEGER');
  addColumn(db, 'approval_requests', 'visit_id', 'INTEGER');
  addColumn(db, 'approval_requests', 'service_code', 'TEXT');
  addColumn(db, 'approval_requests', 'result_note', 'TEXT');
  addColumn(db, 'drugs', 'unit_label', 'TEXT');
  addColumn(db, 'drugs', 'pack_size', 'INTEGER NOT NULL DEFAULT 1');
  addColumn(db, 'drugs', 'pack_type', 'TEXT');
  addColumn(db, 'drugs', 'drops_per_ml', 'INTEGER');
  addColumn(db, 'dispense_items', 'dose_per_intake', 'REAL');
  addColumn(db, 'dispense_items', 'times_per_day', 'INTEGER');
  addColumn(db, 'dispense_items', 'days', 'INTEGER');
  addColumn(db, 'dispense_items', 'total_units', 'INTEGER');
  addColumn(db, 'users', 'permissions', 'TEXT');
  addColumn(db, 'claims', 'batch_id', 'INTEGER');
  addColumn(db, 'claims', 'batch_position', 'INTEGER');
  addColumn(db, 'approval_requests', 'source', "TEXT NOT NULL DEFAULT 'member'");
  addColumn(db, 'claims', 'unit_price_piasters', 'INTEGER');
  addColumn(db, 'services', 'description', 'TEXT');
  addColumn(db, 'services', 'unit', 'TEXT');
  addColumn(db, 'services', 'requires_preapproval', 'INTEGER NOT NULL DEFAULT 1');
  addColumn(db, 'services', 'annual_limit_count', 'INTEGER');
  addColumn(db, 'payments', 'batch_id', 'INTEGER');
  // 2) الفهارس بعد ما الأعمدة والجداول بقت بالشكل الجديد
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
