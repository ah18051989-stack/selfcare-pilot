import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { toPg, pgInsertIgnore, toPgDdl, splitStatements, TABLES_WITHOUT_ID } from './dialect.js';
import { openPgSync } from './pg-sync.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// كل الجداول بترتيب الحذف (الأبناء قبل الآباء)
export const ALL_TABLES = ['claims_rollup', 'approval_stats', 'provider_balances', 'provider_tiers', 'program_limits', 'policy_programs', 'provider_reconciliations', 'settlement_dues', 'settlement_escalations', 'claim_deductions', 'visit_diagnoses', 'diagnosis_conflicts', 'policy_exceptions', 'policy_coverages', 'icd10_codes', 'assistant_exchanges', 'dispense_items', 'dispenses', 'drugs', 'claim_batches', 'visits',
  'pre_authorization_services', 'pre_authorizations', 'appointments', 'assistant_messages', 'assistant_threads', 'documents',
  'payments', 'payment_batches', 'claims', 'approval_requests', 'notifications', 'sessions', 'audit_events',
  'price_list_items', 'services', 'member_ledger', 'price_adjustments', 'price_change_log', 'users', 'providers', 'specialties', 'policies', 'companies'];

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.error('هذه النسخة تحتاج Node.js 22.5 أو أحدث (وحدة node:sqlite). النسخة الحالية: ' + process.version);
  process.exit(1);
}

// نختار المحرك: DATABASE_URL (أو DB_DRIVER=pg) → Postgres، غير كده SQLite للتطوير المحلي
function pickDriver(dbPath, opts = {}) {
  const url = opts.databaseUrl ?? process.env.DATABASE_URL ?? '';
  const forced = (opts.driver ?? process.env.DB_DRIVER ?? '').toLowerCase();
  if (forced === 'sqlite') return 'sqlite';
  if (forced === 'pg' || forced === 'postgres') return url ? 'pg' : 'sqlite';
  if (url && dbPath !== ':memory:') return 'pg';
  return 'sqlite';
}

export function openDb(dbPath, opts = {}) {
  const driver = pickDriver(dbPath, opts);
  if (driver === 'pg') {
    const url = opts.databaseUrl ?? process.env.DATABASE_URL ?? '';
    if (!url) throw new Error('DATABASE_URL مش مضبوط');
    // حماية: ':memory:' مع Postgres معناها "امسح الجداول" — ممنوع منعاً باتاً على قاعدة حقيقية
    if (dbPath === ':memory:' && !opts.reset) {
      throw new Error("ممنوع فتح قاعدة Postgres بمسار ':memory:' — ده بيمسح الجداول. استخدم مسار اسمي زي 'live'.");
    }
    const handle = openPgSync(url);
    // في الاختبارات بنطلب قاعدة فاضية زي :memory: بالظبط
    handle.resetOnMigrate = dbPath === ':memory:' || Boolean(opts.reset);
    return handle;
  }
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.driver = 'sqlite';
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

// Bump this when the migration adds DDL the schema hash cannot see (constraint rebuilds etc.)
const SCHEMA_REVISION = 35;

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

const COLUMN_UPGRADES = [
  ['approval_stats', 'approved_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['approval_stats', 'rejected_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['provider_balances', 'open_invoices', 'INTEGER NOT NULL DEFAULT 0'],
  ['provider_balances', 'billed_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'provider_id', 'INTEGER'],
  ['users', 'subscriber_type', "TEXT NOT NULL DEFAULT 'employee'"],
  ['users', 'show_coverage_limits', 'INTEGER NOT NULL DEFAULT 0'],
  ['approval_requests', 'member_confirmed_at', 'TEXT'],
  ['services', 'requires_tooth', 'INTEGER NOT NULL DEFAULT 0'],
  ['services', 'approval_mode', "TEXT NOT NULL DEFAULT 'auto_approve'"],
  ['services', 'repeat_rule', "TEXT NOT NULL DEFAULT 'off'"],
  ['service_diagnoses', 'note', 'TEXT'],
  ['tooth_procedures', 'note', 'TEXT'],
  ['approval_requests', 'member_confirmed_by', 'INTEGER'],
  ['approval_requests', 'decision_reason_key', 'TEXT'],
  ['approval_requests', 'decision_reason_args', 'TEXT'],
  ['users', 'principal_employee_no', 'TEXT'],
  ['providers', 'parent_id', 'INTEGER'],
  ['providers', 'specialty', 'TEXT'],
  ['providers', 'specialty_id', 'INTEGER'],
  ['visits', 'specialty_id', 'INTEGER'],
  ['visits', 'coverage', "TEXT NOT NULL DEFAULT 'chargeable'"],
  ['visits', 'follow_up_of_visit_id', 'INTEGER'],
  ['approval_requests', 'policy_exception_id', 'INTEGER'],
  ['approval_requests', 'coverage', "TEXT NOT NULL DEFAULT 'chargeable'"],
  ['claims', 'coverage', "TEXT NOT NULL DEFAULT 'chargeable'"],
  ['providers', 'phone', 'TEXT'],
  ['providers', 'created_at', 'TEXT'],
  ['approval_requests', 'unit_price_piasters', 'INTEGER'],
  ['approval_requests', 'created_by', 'INTEGER'],
  ['approval_requests', 'pre_auth_id', 'INTEGER'],
  ['approval_requests', 'visit_id', 'INTEGER'],
  ['approval_requests', 'service_code', 'TEXT'],
  ['approval_requests', 'result_note', 'TEXT'],
  ['drugs', 'unit_label', 'TEXT'],
  ['drugs', 'pack_size', 'INTEGER NOT NULL DEFAULT 1'],
  ['drugs', 'pack_type', 'TEXT'],
  ['drugs', 'drops_per_ml', 'INTEGER'],
  ['dispense_items', 'dose_per_intake', 'REAL'],
  ['dispense_items', 'times_per_day', 'INTEGER'],
  ['dispense_items', 'days', 'INTEGER'],
  ['dispense_items', 'total_units', 'INTEGER'],
  ['users', 'policy_id', 'INTEGER'],
  ['users', 'program_id', 'INTEGER'],
  ['policies', 'waiting_days', 'INTEGER NOT NULL DEFAULT 0'],
  ['policies', 'pre_existing_months', 'INTEGER NOT NULL DEFAULT 0'],
  ['providers', 'tier', "TEXT NOT NULL DEFAULT 'silver'"],
  ['policy_programs', 'tier_ceiling', 'TEXT'],
  ['providers', 'admin_fee_base', "TEXT NOT NULL DEFAULT 'net'"],
  ['users', 'gender', 'TEXT'],
  ['users', 'locale', "TEXT NOT NULL DEFAULT 'en'"],
  ['services', 'gender_restriction', "TEXT NOT NULL DEFAULT 'any'"],
  ['users', 'permissions', 'TEXT'],
  ['approval_requests', 'received_at', 'TEXT'],
  ['approval_requests', 'received_by', 'INTEGER'],
  ['approval_requests', 'delivered_at', 'TEXT'],
  ['approval_requests', 'delivered_by', 'INTEGER'],
  ['claims', 'batch_id', 'INTEGER'],
  ['claims', 'batch_position', 'INTEGER'],
  ['approval_requests', 'source', "TEXT NOT NULL DEFAULT 'member'"],
  ['claims', 'unit_price_piasters', 'INTEGER'],
  ['services', 'description', 'TEXT'],
  ['services', 'name_ar', 'TEXT'],
  ['services', 'unit', 'TEXT'],
  ['services', 'requires_preapproval', 'INTEGER NOT NULL DEFAULT 1'],
  ['services', 'annual_limit_count', 'INTEGER'],
  ['payments', 'batch_id', 'INTEGER'],
  ['assistant_exchanges', 'prescribed_service_id', 'INTEGER'],
  ['visits', 'diagnosis_code', 'TEXT'],
  ['approval_requests', 'started_at', 'TEXT'],
  // ===== كل انتقال حالة له تاريخ ومين عمله =====
  ['approval_requests', 'started_by', 'INTEGER'],
  ['claims', 'created_by', 'INTEGER'],
  ['claims', 'rejected_at', 'TEXT'],
  ['claims', 'rejected_by', 'INTEGER'],
  ['visits', 'closed_at', 'TEXT'],
  ['visits', 'closed_by', 'INTEGER'],
  ['approval_requests', 'diagnosis_code', 'TEXT'],
  ['pre_authorizations', 'diagnosis_code', 'TEXT'],
  // ===== المطالبة المجمعة الشهرية =====
  ['claim_batches', 'period_year', 'INTEGER'],
  ['claim_batches', 'period_month', 'INTEGER'],
  ['claim_batches', 'status', "TEXT NOT NULL DEFAULT 'draft'"],
  ['claim_batches', 'subtotal_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'admin_fee_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'deductions_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'net_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'settled_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'medical_reviewed_by', 'INTEGER'],
  ['claim_batches', 'medical_reviewed_at', 'TEXT'],
  ['claim_batches', 'financial_reviewed_by', 'INTEGER'],
  ['claim_batches', 'financial_reviewed_at', 'TEXT'],
  ['claim_batches', 'reviewed_badge', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'under_payment_at', 'TEXT'],
  ['claim_batches', 'deduction_status', "TEXT NOT NULL DEFAULT 'none'"],
  ['claim_batches', 'final_deduction_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'notice_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'refunded_piasters', 'INTEGER NOT NULL DEFAULT 0'],
  ['claim_batches', 'procedural_reviewed_by', 'INTEGER'],
  ['claim_batches', 'procedural_reviewed_at', 'TEXT'],
  ['claim_batches', 'closed_by', 'INTEGER'],
  ['claim_batches', 'closed_at', 'TEXT'],
  ['claim_batches', 'updated_at', 'TEXT'],
  ['claims', 'batch_invoice_id', 'INTEGER'],
  // نسب مقدم الخدمة: المصاريف الإدارية والضرائب وخصم التعاقد
  ['providers', 'settlement_days', 'INTEGER NOT NULL DEFAULT 60'],
  ['providers', 'admin_fee_bps', 'INTEGER NOT NULL DEFAULT 0'],
  ['providers', 'tax_bps', 'INTEGER NOT NULL DEFAULT 0'],
  ['providers', 'contract_discount_bps', 'INTEGER NOT NULL DEFAULT 0'],
  // تحمّل إضافي على الأدوية لكل مشترك (نسبة من سعر الخدمة)
  ['users', 'drug_loading_bps', 'INTEGER NOT NULL DEFAULT 0'],
];

// قواعد تعارض التشخيصات الافتراضية: تُضاف لو مش موجودة، من غير ما تلمس قاعدة عدّلها المستخدم
const DEFAULT_DIAGNOSIS_CONFLICTS = [
  ['E10.9', 'E11.9', 'Type 1 diabetes (E10.9) and type 2 diabetes (E11.9) cannot both be recorded on the same encounter.',
    'سكري نوع 1 (E10.9) ونوع 2 (E11.9) مش ممكن يتسجلوا في نفس الكشف — راجع التشخيص.'],
  ['I10', 'I95.9', 'Hypertension (I10) and hypotension (I95.9) cannot both be recorded on the same encounter.',
    'ضغط عالي (I10) وضغط واطي (I95.9) مش ممكن يتسجلوا في نفس الكشف — راجع التشخيص.'],
];

function seedDiagnosisConflicts(db) {
  for (const [a, b, en, ar] of DEFAULT_DIAGNOSIS_CONFLICTS) {
    const row = q.get(db, 'SELECT id FROM diagnosis_conflicts WHERE code_a = ? AND code_b = ?', a, b);
    if (!row) {
      q.run(db, `INSERT INTO diagnosis_conflicts (code_a, code_b, reason_en, reason_ar, active, created_at)
                 VALUES (?,?,?,?,1,?)`, a, b, en, ar, new Date().toISOString());
    }
  }
}

export function migrate(db) {
  const schema = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');
  if (db.driver === 'pg') {
    // بصمة المخطط: لو القاعدة متطابقة مبنعملش أي DDL تاني (بيوفر وقت الإقلاع والاختبارات)
    const hash = createHash('sha1').update(schema).update(JSON.stringify(COLUMN_UPGRADES)).update(String(SCHEMA_REVISION)).digest('hex');
    db.exec('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT);');
    const applied = (db.query('SELECT value FROM schema_meta WHERE key = $1', ['schema']).rows[0] || {}).value;
    if (applied === hash && !db.forceRebuild) {
      if (db.resetOnMigrate) db.exec(`TRUNCATE ${ALL_TABLES.join(', ')} RESTART IDENTITY CASCADE;`);
      // قاعدة شغالة بالفعل: نتأكد بس إن قواعد التعارض موجودة (رخيص، وبيسكت لو الجداول لسه مش موجودة)
      try { seedDiagnosisConflicts(db); } catch { /* الجداول هتتعمل في النشر اللي بعده */ }
      return;
    }
    if (db.resetOnMigrate) db.exec(`DROP TABLE IF EXISTS ${ALL_TABLES.join(', ')} CASCADE;`);
    // قاعدة جديدة على Postgres: الجداول بالترتيب اللي يسمح بالمفاتيح الأجنبية، وبعدها الأعمدة، وبعدها الفهارس
    const stmts = splitStatements(toPgDdl(schema));
    const tables = stmts.filter((st) => /^CREATE\s+TABLE/i.test(st));
    const rest = stmts.filter((st) => !/^CREATE\s+TABLE/i.test(st));
    let pending = tables;
    while (pending.length) {
      const next = [];
      let progressed = false;
      for (const st of pending) {
        try { db.exec(`${st};`); progressed = true; } catch (err) {
          if (err.code === '42P01' || /does not exist/i.test(err.message)) next.push(st);
          else throw err;
        }
      }
      if (!progressed) throw new Error('مش قادر أنشئ الجداول: ' + next.map((x) => x.slice(0, 40)).join(' | '));
      pending = next;
    }
    for (const [table, column, definition] of COLUMN_UPGRADES) {
      const def = definition.replace(/\bREAL\b/g, 'DOUBLE PRECISION');
      db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${def};`);
    }
    // A free follow-up consultation carries a zero amount, so the old "> 0" check has to be relaxed
    db.exec('ALTER TABLE approval_requests DROP CONSTRAINT IF EXISTS approval_requests_estimated_amount_piasters_check;');
    db.exec('ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_estimated_amount_piasters_check CHECK (estimated_amount_piasters >= 0);');
    // The role list gained the policy owner: rebuild the check constraint on existing databases
    db.exec('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;');
    db.exec("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','approvals','claims','member','provider','policy_owner'));");
    for (const st of rest) db.exec(`${st};`);
    db.exec(`INSERT INTO schema_meta (key, value) VALUES ('schema', '${hash}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`);
    seedDiagnosisConflicts(db);
    return;
  }
  // 1) الجداول بس الأول: الفهارس بتشاور على أعمدة جديدة، ومينفعش تتعمل قبل الترقية
  db.exec(schema.replace(/^CREATE INDEX[^;]*;/gm, ''));
  upgradeTable(db, schema, 'users', "'policy_owner'");
  upgradeTable(db, schema, 'providers', "'doctor'", { stripSelfFk: true });
  upgradeTable(db, schema, 'approval_requests', 'estimated_amount_piasters >= 0');
  for (const [table, column, definition] of COLUMN_UPGRADES) addColumn(db, table, column, definition);
  seedDiagnosisConflicts(db);

  // 2) الفهارس بعد ما الأعمدة والجداول بقت بالشكل الجديد
  db.exec(schema);
}

export function isEmpty(db) {
  const row = q.get(db, 'SELECT COUNT(*) AS c FROM users');
  return !row || Number(row.c) === 0;
}

// حذف كل البيانات وإرجاع الأكواد المتسلسلة من الأول
export function wipeTables(db, tables = ALL_TABLES) {
  if (db.driver === 'pg') {
    db.exec(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE;`);
    return;
  }
  for (const t of tables) db.exec(`DELETE FROM ${t};`);
  db.exec(`DELETE FROM sqlite_sequence WHERE name IN (${tables.map((t) => `'${t}'`).join(',')});`);
}

function pgRun(db, sql, params) {
  let text = pgInsertIgnore(sql);
  const m = /^\s*INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(sql);
  const wantId = Boolean(m) && !TABLES_WITHOUT_ID.has(m[1].toLowerCase()) && !/\bRETURNING\b/i.test(sql);
  if (wantId) text = `${text.replace(/;\s*$/, '')} RETURNING id`;
  let res;
  try {
    res = db.query(text, params);
  } catch (err) {
    // جدول مفيهوش عمود id: نعيد من غير RETURNING
    if (wantId && /column "id" does not exist/i.test(err.message)) res = db.query(pgInsertIgnore(sql), params);
    else throw err;
  }
  const first = res.rows && res.rows[0];
  return {
    changes: Number(res.rowCount || 0),
    lastId: first && first.id != null ? Number(first.id) : 0,
  };
}

export const q = {
  all: (db, sql, ...params) => (db.driver === 'pg'
    ? db.query(toPg(sql), params).rows
    : db.prepare(sql).all(...params)),
  get: (db, sql, ...params) => (db.driver === 'pg'
    ? db.query(toPg(sql), params).rows[0]
    : db.prepare(sql).get(...params)),
  run: (db, sql, ...params) => (db.driver === 'pg'
    ? pgRun(db, sql, params)
    : (() => {
      const r = db.prepare(sql).run(...params);
      return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
    })()),
};

// معاملة بسيطة: لو حصل خطأ بنرجّع كل حاجة زي ما كانت
export function tx(db, fn) {
  db.exec(db.driver === 'pg' ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}
