-- مخطط قاعدة البيانات (SQLite) - نسخة تجريبية
-- كل المبالغ محفوظة بالقرش (عدد صحيح) لتجنّب أخطاء الكسور العشرية.
-- كل النسب محفوظة بنقاط الأساس (basis points): 1% = 100، 5% = 500.

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','approvals','claims','member')),
  employee_no   TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token   TEXT NOT NULL,
  flash        TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS providers (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT NOT NULL,
  type   TEXT NOT NULL CHECK (type IN ('hospital','clinic','lab','pharmacy','scan')),
  city   TEXT,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS services (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  code                      TEXT NOT NULL UNIQUE,
  name                      TEXT NOT NULL,
  category                  TEXT NOT NULL,
  contract_price_piasters   INTEGER NOT NULL CHECK (contract_price_piasters > 0),
  patient_share_bps         INTEGER NOT NULL DEFAULT 0 CHECK (patient_share_bps BETWEEN 0 AND 10000),
  patient_share_cap_piasters INTEGER,
  admin_fee_bps             INTEGER NOT NULL DEFAULT 500 CHECK (admin_fee_bps BETWEEN 0 AND 10000),
  active                    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_no                  TEXT NOT NULL UNIQUE,
  member_id                   INTEGER NOT NULL REFERENCES users(id),
  service_id                  INTEGER NOT NULL REFERENCES services(id),
  provider_id                 INTEGER NOT NULL REFERENCES providers(id),
  medical_recommendation      TEXT NOT NULL,
  estimated_amount_piasters   INTEGER NOT NULL CHECK (estimated_amount_piasters > 0),
  patient_share_estimate_piasters INTEGER NOT NULL DEFAULT 0,
  status                      TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','documents_requested')),
  decided_by                  INTEGER REFERENCES users(id),
  decided_at                  TEXT,
  decision_reason             TEXT,
  created_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS claims (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_no              TEXT NOT NULL UNIQUE,
  approval_request_id   INTEGER NOT NULL UNIQUE REFERENCES approval_requests(id),
  member_id             INTEGER NOT NULL REFERENCES users(id),
  provider_id           INTEGER NOT NULL REFERENCES providers(id),
  service_id            INTEGER NOT NULL REFERENCES services(id),
  status                TEXT NOT NULL CHECK (status IN ('received','calculated','partially_paid','paid','rejected')),
  invoice_no            TEXT,
  invoice_amount_piasters INTEGER,
  billable_piasters     INTEGER,
  discount_piasters     INTEGER NOT NULL DEFAULT 0,
  admin_fee_piasters    INTEGER NOT NULL DEFAULT 0,
  patient_share_piasters INTEGER NOT NULL DEFAULT 0,
  net_payable_piasters  INTEGER NOT NULL DEFAULT 0,
  paid_piasters         INTEGER NOT NULL DEFAULT 0,
  rejection_reason      TEXT,
  calculated_by         INTEGER REFERENCES users(id),
  calculated_at         TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id       INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
  method         TEXT NOT NULL CHECK (method IN ('bank_transfer','cheque','cash')),
  reference      TEXT,
  note           TEXT,
  created_by     INTEGER NOT NULL REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  link       TEXT,
  read_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS audit_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id   INTEGER,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  TEXT,
  details    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_requests_member ON approval_requests(member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_status ON approval_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_member ON claims(member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
