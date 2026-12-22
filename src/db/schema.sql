-- مخطط قاعدة البيانات (SQLite) - نسخة تجريبية
-- كل المبالغ محفوظة بالقرش (عدد صحيح) لتجنّب أخطاء الكسور العشرية.
-- كل النسب محفوظة بنقاط الأساس (basis points): 1% = 100، 5% = 500.


-- ===== Companies and their health policies =====
CREATE TABLE IF NOT EXISTS companies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  code          TEXT UNIQUE,
  contact_email TEXT,
  phone         TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- A policy belongs to a company, runs for a term (12 months by default) and extends on its end date.
CREATE TABLE IF NOT EXISTS policies (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id        INTEGER NOT NULL REFERENCES companies(id),
  policy_no         TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  start_date        TEXT NOT NULL,
  end_date          TEXT NOT NULL,
  term_months       INTEGER NOT NULL DEFAULT 12,
  auto_renew        INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','suspended')),
  pool_piasters     INTEGER NOT NULL DEFAULT 0,
  pool_used_piasters INTEGER NOT NULL DEFAULT 0,
  -- الأهلية: فترة انتظار قبل بدء التغطية، ومدة انتظار الحالات السابقة
  waiting_days     INTEGER NOT NULL DEFAULT 0,
  pre_existing_months INTEGER NOT NULL DEFAULT 0,
  notes             TEXT,
  created_by        INTEGER REFERENCES users(id),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- ===== برامج الوثيقة: الوثيقة فيها برنامج أو أكتر، وكل برنامج حدوده ونسب تحمّله =====
CREATE TABLE IF NOT EXISTS policy_programs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id          INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  name_ar            TEXT,
  annual_max_piasters INTEGER NOT NULL DEFAULT 0,
  -- سقف الفئة: بريميوم بيوصل لكل المقدمين، وجولد لحد الجولد، وسيلفر للسيلفر بس
  tier_ceiling       TEXT,
  note               TEXT,
  active             INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_policy_programs_policy ON policy_programs(policy_id);

CREATE TABLE IF NOT EXISTS program_limits (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  program_id         INTEGER NOT NULL REFERENCES policy_programs(id) ON DELETE CASCADE,
  category           TEXT NOT NULL,
  sub_limit_piasters INTEGER NOT NULL DEFAULT 0,
  copay_bps          INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (program_id, category)
);

-- The contract: what the policy covers and what it excludes, by category or by service.
CREATE TABLE IF NOT EXISTS policy_coverages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id  INTEGER NOT NULL REFERENCES policies(id),
  scope      TEXT NOT NULL CHECK (scope IN ('service','category')),
  service_id INTEGER REFERENCES services(id),
  category   TEXT,
  coverage   TEXT NOT NULL CHECK (coverage IN ('covered','excluded')),
  note       TEXT
);

-- Exceptions: a non-covered service approved by the policy owner, paid out of the policy pool.
CREATE TABLE IF NOT EXISTS policy_exceptions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id       INTEGER NOT NULL REFERENCES policies(id),
  member_id       INTEGER NOT NULL REFERENCES users(id),
  service_id      INTEGER NOT NULL REFERENCES services(id),
  request_id      INTEGER REFERENCES approval_requests(id),
  amount_piasters INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by      INTEGER REFERENCES users(id),
  decided_at      TEXT,
  reason          TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','approvals','claims','member','provider','policy_owner')),
  employee_no   TEXT,
  -- نوع المشترك: الموظف الأساسي، أو تابع (زوج/زوجة أو ابن) بيتحسب على الرقم الوظيفي للموظف، أو متقاعد
  subscriber_type TEXT NOT NULL DEFAULT 'employee'
    CHECK (subscriber_type IN ('employee','spouse','child','parent','retiree')),
  -- صلاحية يمنحها صاحب الوثيقة للمشترك: يشوف حدود التغطية ولا لأ
  show_coverage_limits INTEGER NOT NULL DEFAULT 0,
  principal_employee_no TEXT,
  provider_id   INTEGER REFERENCES providers(id),
  policy_id     INTEGER REFERENCES policies(id),
  -- البرنامج العلاجي اللي المشترك بيمشي على حدوده: حدود البرنامج هي حدوده هو
  program_id    INTEGER REFERENCES policy_programs(id),
  gender        TEXT CHECK (gender IN ('male','female')),
  locale        TEXT NOT NULL DEFAULT 'ar' CHECK (locale IN ('en','ar')),
  permissions   TEXT,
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

-- الشبكة الطبية: مستشفى/عيادة/معمل/صيدلية/مركز أشعة، والطبيب بيكون تابع لمستشفى أو عيادة (parent_id)

-- Fixed specialty list: a doctor belongs to one specialty, and every encounter records the specialty it was run under.
CREATE TABLE IF NOT EXISTS specialties (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS providers (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  settlement_days INTEGER NOT NULL DEFAULT 60,
  -- فئة مقدم الخدمة: كود من جدول فئات الشبكة (بريميوم > جولد > سيلفر)
  tier            TEXT NOT NULL DEFAULT 'silver',
  -- قاعدة حساب المصاريف الإدارية: على الصافي بعد تحمّل المشترك، أو على المبلغ المحتسب
  admin_fee_base  TEXT NOT NULL DEFAULT 'net' CHECK (admin_fee_base IN ('net','billable')),
  name      TEXT NOT NULL,
  type      TEXT NOT NULL CHECK (type IN ('hospital','clinic','lab','pharmacy','scan','doctor')),
  city      TEXT,
  parent_id INTEGER REFERENCES providers(id),
  specialty TEXT,
  specialty_id INTEGER REFERENCES specialties(id),
  phone     TEXT,
  active    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- ===== فئات مقدمي الخدمة في الشبكة: هرمية، والأسماء قابلة للتعديل =====
CREATE TABLE IF NOT EXISTS provider_tiers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  name_ar    TEXT,
  level      INTEGER NOT NULL DEFAULT 1,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS services (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  code                      TEXT NOT NULL UNIQUE,
  name                      TEXT NOT NULL,
  name_ar  TEXT,
  category                  TEXT NOT NULL,
  description               TEXT,
  unit                      TEXT,
  requires_preapproval      INTEGER NOT NULL DEFAULT 1,
  gender_restriction        TEXT NOT NULL DEFAULT 'any' CHECK (gender_restriction IN ('any','female')),
  annual_limit_count        INTEGER,
  -- خدمة أسنان: كل إجراء لازم يكون مربوط بسن بترقيم FDI
  requires_tooth            INTEGER NOT NULL DEFAULT 0,
  -- قاعدة الموافقة: تلقائي، رفض تلقائي، أو مراجعة
  approval_mode             TEXT NOT NULL DEFAULT 'auto_approve'
    CHECK (approval_mode IN ('auto_approve','auto_reject','review')),
  -- قاعدة التكرار: مفيش، أو سلّم حسب المدة من آخر استخدام
  repeat_rule               TEXT NOT NULL DEFAULT 'off' CHECK (repeat_rule IN ('off','escalate')),
  contract_price_piasters   INTEGER NOT NULL CHECK (contract_price_piasters > 0),
  patient_share_bps         INTEGER NOT NULL DEFAULT 0 CHECK (patient_share_bps BETWEEN 0 AND 10000),
  patient_share_cap_piasters INTEGER,
  admin_fee_bps             INTEGER NOT NULL DEFAULT 500 CHECK (admin_fee_bps BETWEEN 0 AND 10000),
  active                    INTEGER NOT NULL DEFAULT 1
);

-- قائمة أسعار كل مقدم خدمة: سعر الخدمة عنده. لو مفيش سطر، بيتحسب بسعر التعاقد العام للخدمة.
-- الطبيب اللي مالوش سطر بيورث سعر المستشفى/العيادة التابع لها.
CREATE TABLE IF NOT EXISTS price_list_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id   INTEGER NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  service_id    INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  price_piasters INTEGER NOT NULL CHECK (price_piasters > 0),
  note          TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  updated_by    INTEGER REFERENCES users(id),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (provider_id, service_id)
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_no                  TEXT NOT NULL UNIQUE,
  member_id                   INTEGER NOT NULL REFERENCES users(id),
  service_id                  INTEGER NOT NULL REFERENCES services(id),
  provider_id                 INTEGER NOT NULL REFERENCES providers(id),
  medical_recommendation      TEXT NOT NULL,
  diagnosis_code              TEXT,
  coverage                    TEXT NOT NULL DEFAULT 'chargeable',
  policy_exception_id         INTEGER REFERENCES policy_exceptions(id),
  estimated_amount_piasters   INTEGER NOT NULL CHECK (estimated_amount_piasters >= 0),
  unit_price_piasters         INTEGER,
  created_by                  INTEGER REFERENCES users(id),
  source                      TEXT NOT NULL DEFAULT 'member',
  pre_auth_id                 INTEGER REFERENCES pre_authorizations(id),
  patient_share_estimate_piasters INTEGER NOT NULL DEFAULT 0,
  status                      TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','documents_requested')),
  decided_by                  INTEGER REFERENCES users(id),
  decided_at                  TEXT,
  decision_reason             TEXT,
  result_note                 TEXT,
  -- تنفيذ الخدمة عند مقدم الخدمة المتخصص: استلام، وبعدها تسليم للمشترك
  received_at                 TEXT,
  started_at    TEXT,
  started_by    INTEGER REFERENCES users(id),
  received_by                 INTEGER REFERENCES users(id),
  delivered_at                TEXT,
  delivered_by                INTEGER REFERENCES users(id),
  -- تأكيد المشترك من منصته إنه استلم الخدمة
  member_confirmed_at         TEXT,
  member_confirmed_by         INTEGER REFERENCES users(id),
  decision_reason_key         TEXT,
  decision_reason_args        TEXT,
  created_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS service_diagnoses (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  service_id INTEGER NOT NULL REFERENCES services(id),
  code       TEXT NOT NULL,
  mode       TEXT NOT NULL DEFAULT 'allow' CHECK (mode IN ('allow','review')),
  note       TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (service_id, code)
);

-- ===== رصيد المشترك =====
-- كل حركة على رصيد المشترك: حجز تقديري عند الطلب، واسترداد الفرق عند الإغلاق بسعر أقل.
-- ===== سجل تغييرات الأسعار =====
-- الشبكة الطبية بتغيّر سعر الخدمة مباشرة. التغيير مش بأثر رجعي: الطلبات القائمة بتحتفظ بسعرها.
CREATE TABLE IF NOT EXISTS price_change_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  service_id     INTEGER NOT NULL REFERENCES services(id),
  provider_id    INTEGER REFERENCES providers(id),
  old_piasters   INTEGER NOT NULL,
  new_piasters   INTEGER NOT NULL,
  note           TEXT,
  changed_by     INTEGER REFERENCES users(id),
  changed_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS member_ledger (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id           INTEGER NOT NULL REFERENCES users(id),
  approval_request_id INTEGER REFERENCES approval_requests(id),
  kind                TEXT NOT NULL CHECK (kind IN ('estimate','refund','adjust')),
  amount_piasters     INTEGER NOT NULL,
  note                TEXT,
  created_at          TEXT NOT NULL
);

-- ===== طلبات تعديل السعر =====
-- مقدم الخدمة بيقفل الخدمة بسعر أعلى من التقديري: لازم موافقة إدارة الموافقات الطبية.
CREATE TABLE IF NOT EXISTS price_adjustments (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_request_id INTEGER NOT NULL REFERENCES approval_requests(id),
  requested_by        INTEGER REFERENCES users(id),
  old_piasters        INTEGER NOT NULL,
  new_piasters        INTEGER NOT NULL,
  reason              TEXT,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by          INTEGER REFERENCES users(id),
  decided_at          TEXT,
  decision_note       TEXT,
  created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tooth_procedures (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id            INTEGER NOT NULL REFERENCES users(id),
  visit_id             INTEGER REFERENCES visits(id),
  approval_request_id  INTEGER REFERENCES approval_requests(id),
  tooth_fdi            INTEGER NOT NULL,
  procedure_code       TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','approved','completed','cancelled')),
  performed_by         INTEGER REFERENCES users(id),
  performed_at         TEXT,
  note                 TEXT,
  created_by           INTEGER REFERENCES users(id),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_tooth_procedures_member ON tooth_procedures(member_id, tooth_fdi);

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
  unit_price_piasters   INTEGER,
  billable_piasters     INTEGER,
  discount_piasters     INTEGER NOT NULL DEFAULT 0,
  admin_fee_piasters    INTEGER NOT NULL DEFAULT 0,
  patient_share_piasters INTEGER NOT NULL DEFAULT 0,
  net_payable_piasters  INTEGER NOT NULL DEFAULT 0,
  paid_piasters         INTEGER NOT NULL DEFAULT 0,
  rejection_reason      TEXT,
  coverage              TEXT NOT NULL DEFAULT 'chargeable',
  calculated_by         INTEGER REFERENCES users(id),
  calculated_at         TEXT,
  -- مين استلم المطالبة (تاريخ الاستلام = created_at) ومين رفضها وامتى
  created_by            INTEGER REFERENCES users(id),
  rejected_at           TEXT,
  rejected_by           INTEGER REFERENCES users(id),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- سجل الوثائق: مستندات مرتبطة بطلب موافقة أو مطالبة (بيانات وصفية + حالة، مفيش ملفات ثنائية في النسخة دي)
CREATE TABLE IF NOT EXISTS documents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type   TEXT NOT NULL CHECK (entity_type IN ('request','claim')),
  entity_id     INTEGER NOT NULL,
  doc_type      TEXT NOT NULL,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('requested','received','accepted','rejected')),
  reference     TEXT,
  note          TEXT,
  requested_by  INTEGER REFERENCES users(id),
  requested_at  TEXT,
  uploaded_by   INTEGER REFERENCES users(id),
  uploaded_at   TEXT,
  reviewed_by   INTEGER REFERENCES users(id),
  reviewed_at   TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- دفعات مجمّعة لمقدم خدمة (سداد أكتر من مطالبة في تحويل واحد)
CREATE TABLE IF NOT EXISTS payment_batches (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no       TEXT NOT NULL UNIQUE,
  provider_id    INTEGER NOT NULL REFERENCES providers(id),
  method         TEXT NOT NULL CHECK (method IN ('bank_transfer','cheque','cash')),
  reference      TEXT,
  note           TEXT,
  total_piasters INTEGER NOT NULL DEFAULT 0,
  claims_count   INTEGER NOT NULL DEFAULT 0,
  created_by     INTEGER REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id       INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
  method         TEXT NOT NULL CHECK (method IN ('bank_transfer','cheque','cash')),
  reference      TEXT,
  note           TEXT,
  batch_id       INTEGER REFERENCES payment_batches(id),
  created_by     INTEGER NOT NULL REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- المساعد الذكي: محادثات لكل حساب (مع نفسه أو مع مساعد حساب تاني) + الأفعال اللي نفّذها
CREATE TABLE IF NOT EXISTS assistant_threads (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_user_id INTEGER REFERENCES users(id),
  kind         TEXT NOT NULL CHECK (kind IN ('self','peer')),
  title        TEXT NOT NULL,
  last_intent  TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  INTEGER NOT NULL REFERENCES assistant_threads(id) ON DELETE CASCADE,
  author     TEXT NOT NULL CHECK (author IN ('user','assistant','peer')),
  body       TEXT NOT NULL,
  action     TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- المواعيد اللي المساعد بيحجزها للمشترك عند مقدم الخدمة
CREATE TABLE IF NOT EXISTS appointments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id   INTEGER NOT NULL REFERENCES users(id),
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  service_id  INTEGER REFERENCES services(id),
  request_id  INTEGER REFERENCES approval_requests(id),
  scheduled_at TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('booked','completed','canceled')),
  note        TEXT,
  created_by  INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- الموافقات المسبقة: بتصدرها منصة الموافقات من غير طلب مقدم الخدمة
CREATE TABLE IF NOT EXISTS pre_authorizations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  auth_no       TEXT NOT NULL UNIQUE,
  member_id     INTEGER NOT NULL REFERENCES users(id),
  provider_id   INTEGER REFERENCES providers(id),
  kind          TEXT NOT NULL CHECK (kind IN ('standard','chronic')),
  status        TEXT NOT NULL CHECK (status IN ('active','canceled')),
  valid_from    TEXT NOT NULL,
  valid_to      TEXT NOT NULL,
  quantity_limit INTEGER NOT NULL DEFAULT 1,
  quantity_used INTEGER NOT NULL DEFAULT 0,
  monthly_count INTEGER,
  amount_cap_piasters INTEGER,
  amount_used_piasters INTEGER NOT NULL DEFAULT 0,
  reason        TEXT NOT NULL,
  notes         TEXT,
  created_by    INTEGER REFERENCES users(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  canceled_by   INTEGER REFERENCES users(id),
  canceled_at   TEXT,
  cancel_reason TEXT
);

CREATE TABLE IF NOT EXISTS pre_authorization_services (
  auth_id    INTEGER NOT NULL REFERENCES pre_authorizations(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id),
  PRIMARY KEY (auth_id, service_id)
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
CREATE INDEX IF NOT EXISTS idx_requests_provider ON approval_requests(provider_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_member ON claims(member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_provider ON claims(provider_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_prices_provider ON price_list_items(provider_id, service_id);
CREATE INDEX IF NOT EXISTS idx_providers_parent ON providers(parent_id);

-- فهارس البحث على الحجم الكبير (50 ألف حساب): الكود الوظيفي والاسم والوثيقة والمقدم
CREATE INDEX IF NOT EXISTS idx_users_employee_no ON users(employee_no);
CREATE INDEX IF NOT EXISTS idx_users_full_name ON users(full_name);
CREATE INDEX IF NOT EXISTS idx_users_policy ON users(policy_id, role);
CREATE INDEX IF NOT EXISTS idx_users_role_active ON users(role, active);
CREATE INDEX IF NOT EXISTS idx_providers_name ON providers(name);
CREATE INDEX IF NOT EXISTS idx_policies_policy_no ON policies(policy_no);
-- فهارس مركبة للأحمال الكبيرة: الوثيقة + الحالة + التاريخ، والمقدم + الحالة + التاريخ
CREATE INDEX IF NOT EXISTS idx_claims_provider_status_date ON claims(provider_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_member_date ON claims(member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_batch_status ON claims(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_requests_provider_status ON approval_requests(provider_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_member_date ON approval_requests(member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_claim ON payments(claim_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dues_provider_status ON settlement_dues(provider_id, status);
CREATE INDEX IF NOT EXISTS idx_deductions_provider_status ON claim_deductions(provider_id, status);
CREATE INDEX IF NOT EXISTS idx_programs_policy_active ON policy_programs(policy_id, active);

CREATE INDEX IF NOT EXISTS idx_documents_entity ON documents(entity_type, entity_id);

-- ICD-10 (WHO core): a local code list, no external API at runtime. name_ar stays empty for now.
CREATE TABLE IF NOT EXISTS icd10_codes (
  code     TEXT PRIMARY KEY,
  name_en  TEXT NOT NULL,
  name_ar  TEXT,
  chapter  TEXT,
  active   INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_icd10_name ON icd10_codes(name_en);
CREATE INDEX IF NOT EXISTS idx_policies_company ON policies(company_id, status);
CREATE INDEX IF NOT EXISTS idx_coverages_policy ON policy_coverages(policy_id);
CREATE INDEX IF NOT EXISTS idx_exceptions_policy ON policy_exceptions(policy_id, status);
CREATE INDEX IF NOT EXISTS idx_users_policy ON users(policy_id);
CREATE INDEX IF NOT EXISTS idx_payments_batch ON payments(batch_id);
CREATE INDEX IF NOT EXISTS idx_batches_provider ON payment_batches(provider_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assistant_threads ON assistant_threads(owner_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_assistant_messages ON assistant_messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_appointments_member ON appointments(member_id, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS idx_appointments_provider ON appointments(provider_id, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS idx_preauth_member ON pre_authorizations(member_id, valid_to DESC);
CREATE INDEX IF NOT EXISTS idx_preauth_status ON pre_authorizations(status, valid_to);
CREATE INDEX IF NOT EXISTS idx_preauth_services ON pre_authorization_services(service_id);

-- ===== منظومة الكشف الإلكتروني =====
-- كل كشف بياخد كود واحد، وكل خدمة (استشارة/أشعة/تحاليل/دواء) بتتربط بالكشف ده.
CREATE TABLE IF NOT EXISTS visits (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_no    TEXT NOT NULL UNIQUE,
  member_id   INTEGER NOT NULL REFERENCES users(id),
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  doctor_id   INTEGER REFERENCES users(id),
  visit_date  TEXT NOT NULL,
  complaint   TEXT,
  diagnosis   TEXT,
  diagnosis_code TEXT,
  specialty_id INTEGER REFERENCES specialties(id),
  coverage   TEXT NOT NULL DEFAULT 'chargeable' CHECK (coverage IN ('chargeable','free_follow_up')),
  follow_up_of_visit_id INTEGER REFERENCES visits(id),
  plan        TEXT,
  notes       TEXT,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at   TEXT,
  closed_by   INTEGER REFERENCES users(id),
  created_by  INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- تشخيصات الكشف: الكشف ممكن يحمل أكتر من كود ICD-10، بحد أدنى كود واحد (is_primary = 1 للأول).
-- visits.diagnosis_code بيفضل فيه الكود الأساسي عشان التقارير والطلبات اللي بتاخده من الكشف.
CREATE TABLE IF NOT EXISTS visit_diagnoses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_id    INTEGER NOT NULL REFERENCES visits(id),
  code        TEXT NOT NULL,
  name_en     TEXT,
  is_primary  INTEGER NOT NULL DEFAULT 0,
  extra_text  TEXT,
  position    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- قواعد تعارض التشخيصات: أي زوج أكواد متناقض (ضغط عالي مع واطي، سكري نوع 1 مع نوع 2...)
-- القواعد بتتقرأ من الجدول، مش مكتوبة في الكود، فالإضافة بتحصل من غير نشر جديد.
CREATE TABLE IF NOT EXISTS diagnosis_conflicts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code_a      TEXT NOT NULL,
  code_b      TEXT NOT NULL,
  reason_en   TEXT NOT NULL,
  reason_ar   TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (code_a, code_b)
);
CREATE INDEX IF NOT EXISTS idx_visit_diagnoses_visit ON visit_diagnoses(visit_id);

-- باتش تقديم المطالبات من مقدم الخدمة: كل خدمة في الباتش بتاخد رقم إنفويس حسب ترتيبها
CREATE TABLE IF NOT EXISTS claim_batches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no    TEXT NOT NULL UNIQUE,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  note        TEXT,
  created_by  INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  status      TEXT NOT NULL DEFAULT 'procedural',
  procedural_reviewed_by INTEGER,
  procedural_reviewed_at TEXT,
  medical_reviewed_by    INTEGER,
  medical_reviewed_at    TEXT,
  financial_reviewed_by  INTEGER,
  financial_reviewed_at  TEXT,
  closed_by   INTEGER,
  closed_at   TEXT,
  updated_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_visits_member ON visits(member_id, visit_date DESC);
CREATE INDEX IF NOT EXISTS idx_visits_provider ON visits(provider_id, visit_date DESC);
CREATE INDEX IF NOT EXISTS idx_requests_visit ON approval_requests(visit_id);
CREATE INDEX IF NOT EXISTS idx_claim_batches_provider ON claim_batches(provider_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claims_batch ON claims(batch_id);

-- ===== نظام صرف الأدوية الموحد =====
CREATE TABLE IF NOT EXISTS drugs (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  code                      TEXT NOT NULL UNIQUE,
  trade_name                TEXT NOT NULL,
  active_ingredient         TEXT NOT NULL,
  form                      TEXT,
  strength                  TEXT,
  unit_label                TEXT,
  pack_size                 INTEGER NOT NULL DEFAULT 1,
  pack_type                 TEXT,
  drops_per_ml              INTEGER,
  public_price_piasters     INTEGER NOT NULL CHECK (public_price_piasters > 0),
  contract_price_piasters   INTEGER NOT NULL CHECK (contract_price_piasters > 0),
  patient_share_bps         INTEGER NOT NULL DEFAULT 0 CHECK (patient_share_bps BETWEEN 0 AND 10000),
  patient_share_cap_piasters INTEGER,
  chronic                   INTEGER NOT NULL DEFAULT 0,
  active                    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS dispenses (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  dispense_no              TEXT NOT NULL UNIQUE,
  member_id                INTEGER NOT NULL REFERENCES users(id),
  pharmacy_id              INTEGER NOT NULL REFERENCES providers(id),
  pharmacist_id            INTEGER REFERENCES users(id),
  pre_auth_id              INTEGER REFERENCES pre_authorizations(id),
  request_id               INTEGER REFERENCES approval_requests(id),
  claim_id                 INTEGER REFERENCES claims(id),
  note                     TEXT,
  total_public_piasters    INTEGER NOT NULL DEFAULT 0,
  total_contract_piasters  INTEGER NOT NULL DEFAULT 0,
  patient_share_piasters   INTEGER NOT NULL DEFAULT 0,
  net_payable_piasters     INTEGER NOT NULL DEFAULT 0,
  created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS dispense_items (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  dispense_id             INTEGER NOT NULL REFERENCES dispenses(id) ON DELETE CASCADE,
  drug_id                 INTEGER NOT NULL REFERENCES drugs(id),
  quantity                INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  dose_per_intake         REAL,
  times_per_day           INTEGER,
  days                    INTEGER,
  total_units             INTEGER,
  unit_public_piasters    INTEGER NOT NULL,
  unit_contract_piasters  INTEGER NOT NULL,
  patient_share_piasters  INTEGER NOT NULL DEFAULT 0,
  net_piasters            INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_dispenses_member ON dispenses(member_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dispenses_pharmacy ON dispenses(pharmacy_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dispenses_preauth ON dispenses(pre_auth_id);
CREATE INDEX IF NOT EXISTS idx_dispense_items_dispense ON dispense_items(dispense_id);
CREATE INDEX IF NOT EXISTS idx_dispense_items_drug ON dispense_items(drug_id);

-- ===== مساعد لكل حساب + محادثات المساعدين (v0.9.0) =====
CREATE TABLE IF NOT EXISTS assistant_exchanges (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_id             INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  visit_no             TEXT NOT NULL,
  from_user_id         INTEGER NOT NULL REFERENCES users(id),
  to_user_id           INTEGER REFERENCES users(id),
  provider_id          INTEGER REFERENCES providers(id),
  question             TEXT NOT NULL,
  response_text        TEXT,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','answered','refused')),
  engine               TEXT,
  drug_note            TEXT,
  prescribed_service_id INTEGER REFERENCES services(id),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  answered_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_assistant_exchanges_visit ON assistant_exchanges(visit_id);
CREATE INDEX IF NOT EXISTS idx_assistant_exchanges_users ON assistant_exchanges(from_user_id, to_user_id);

-- ===== مطالبة مجمعة شهرية لمقدم الخدمة + الفواتير الإلكترونية (v0.11.0) =====
-- الباتش الواحد = مقدم خدمة واحد في شهر واحد، وجواه فاتورة إلكترونية لكل شركة
CREATE TABLE IF NOT EXISTS batch_invoices (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id               INTEGER NOT NULL REFERENCES claim_batches(id) ON DELETE CASCADE,
  invoice_no             TEXT NOT NULL,
  invoice_date           TEXT,
  company_id             INTEGER REFERENCES companies(id),
  total_piasters         INTEGER NOT NULL DEFAULT 0,
  uploaded               INTEGER NOT NULL DEFAULT 0,
  uploaded_by            INTEGER REFERENCES users(id),
  uploaded_at            TEXT,
  file_ref               TEXT,
  medical_review_status  TEXT NOT NULL DEFAULT 'pending',
  medical_reviewed_by    INTEGER REFERENCES users(id),
  medical_reviewed_at    TEXT,
  financial_review_status TEXT NOT NULL DEFAULT 'pending',
  financial_reviewed_by  INTEGER REFERENCES users(id),
  financial_reviewed_at  TEXT,
  created_by             INTEGER REFERENCES users(id),
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (batch_id, invoice_no)
);
CREATE INDEX IF NOT EXISTS idx_batch_invoices_batch ON batch_invoices(batch_id);

-- إشعار خصم: على مستوى الخدمة (خصم تعاقد/تحمّل) أو على مستوى الباتش (مصاريف إدارية)
CREATE TABLE IF NOT EXISTS deduction_notices (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  notice_no       TEXT NOT NULL UNIQUE,
  batch_id        INTEGER NOT NULL REFERENCES claim_batches(id) ON DELETE CASCADE,
  invoice_id      INTEGER REFERENCES batch_invoices(id) ON DELETE CASCADE,
  claim_id        INTEGER REFERENCES claims(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  amount_piasters INTEGER NOT NULL DEFAULT 0,
  reason_code     TEXT,
  note            TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_deduction_notices_batch ON deduction_notices(batch_id);

-- إشعار خصم ضريبي: كيان منفصل عن إشعار الخصم العادي
CREATE TABLE IF NOT EXISTS tax_deduction_notices (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  notice_no       TEXT NOT NULL UNIQUE,
  batch_id        INTEGER NOT NULL REFERENCES claim_batches(id) ON DELETE CASCADE,
  invoice_id      INTEGER REFERENCES batch_invoices(id) ON DELETE CASCADE,
  amount_piasters INTEGER NOT NULL DEFAULT 0,
  rate_bp         INTEGER,
  reference       TEXT,
  note            TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_tax_notices_batch ON tax_deduction_notices(batch_id);

-- إشعار سداد: بيتولد مع كل دفعة على فاتورة
CREATE TABLE IF NOT EXISTS settlement_notices (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  notice_no       TEXT NOT NULL UNIQUE,
  batch_id        INTEGER NOT NULL REFERENCES claim_batches(id) ON DELETE CASCADE,
  invoice_id      INTEGER NOT NULL REFERENCES batch_invoices(id) ON DELETE CASCADE,
  paid_piasters   INTEGER NOT NULL DEFAULT 0,
  deducted_piasters INTEGER NOT NULL DEFAULT 0,
  method          TEXT NOT NULL DEFAULT 'bank_transfer',
  reference       TEXT,
  note            TEXT,
  paid_at         TEXT NOT NULL,
  created_by      INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_settlement_notices_batch ON settlement_notices(batch_id);

CREATE TABLE IF NOT EXISTS settlement_notice_lines (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  notice_id         INTEGER NOT NULL REFERENCES settlement_notices(id) ON DELETE CASCADE,
  claim_id          INTEGER REFERENCES claims(id) ON DELETE SET NULL,
  claim_no          TEXT,
  paid_piasters     INTEGER NOT NULL DEFAULT 0,
  deducted_piasters INTEGER NOT NULL DEFAULT 0,
  reason            TEXT
);
CREATE INDEX IF NOT EXISTS idx_settlement_lines_notice ON settlement_notice_lines(notice_id);

-- طلب إعادة مراجعة خلال 15 يوم من إشعار السداد
CREATE TABLE IF NOT EXISTS rereview_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_no    TEXT NOT NULL UNIQUE,
  batch_id      INTEGER NOT NULL REFERENCES claim_batches(id) ON DELETE CASCADE,
  notice_id     INTEGER REFERENCES settlement_notices(id) ON DELETE SET NULL,
  requested_by  INTEGER REFERENCES users(id),
  status        TEXT NOT NULL DEFAULT 'open',
  due_at        TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  answered_by   INTEGER REFERENCES users(id),
  answered_at   TEXT,
  closed_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_rereview_batch ON rereview_requests(batch_id);

CREATE TABLE IF NOT EXISTS rereview_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    INTEGER NOT NULL REFERENCES rereview_requests(id) ON DELETE CASCADE,
  claim_id      INTEGER REFERENCES claims(id) ON DELETE SET NULL,
  claim_no      TEXT,
  deduction_piasters INTEGER NOT NULL DEFAULT 0,
  provider_reason TEXT,
  decision      TEXT NOT NULL DEFAULT 'pending',
  answer        TEXT,
  decided_by    INTEGER REFERENCES users(id),
  decided_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_rereview_items_request ON rereview_items(request_id);

-- نسب خصم التعاقد لكل فئة خدمة عند مقدم خدمة (مثلاً أدوية محلية 14%، مستوردة 7%)
CREATE TABLE IF NOT EXISTS provider_category_rates (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id   INTEGER NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  category      TEXT NOT NULL,
  discount_bps  INTEGER NOT NULL DEFAULT 0,
  updated_by    INTEGER REFERENCES users(id),
  updated_at    TEXT,
  UNIQUE (provider_id, category)
);
CREATE INDEX IF NOT EXISTS idx_provider_category_rates ON provider_category_rates(provider_id);

-- ===== الاستقطاعات على المطالبة المجمعة =====
CREATE TABLE IF NOT EXISTS claim_deductions (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id              INTEGER NOT NULL REFERENCES claim_batches(id) ON DELETE CASCADE,
  claim_id              INTEGER REFERENCES claims(id) ON DELETE CASCADE,
  provider_id           INTEGER NOT NULL REFERENCES providers(id),
  category              TEXT NOT NULL,
  amount_piasters       INTEGER NOT NULL CHECK (amount_piasters > 0),
  reason                TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'with_provider',
  provider_action       TEXT,
  provider_response     TEXT,
  provider_responded_by INTEGER REFERENCES users(id),
  provider_responded_at TEXT,
  claims_decision       TEXT,
  refund_piasters       INTEGER NOT NULL DEFAULT 0,
  claims_note           TEXT,
  claims_decided_by     INTEGER REFERENCES users(id),
  claims_decided_at     TEXT,
  created_by            INTEGER REFERENCES users(id),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_claim_deductions_batch ON claim_deductions(batch_id);
CREATE INDEX IF NOT EXISTS idx_claim_deductions_claim ON claim_deductions(claim_id);

-- ===== التسوية السنوية على جانب الشبكة: مرة كل سنة لكل مقدم خدمة =====
CREATE TABLE IF NOT EXISTS provider_reconciliations (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id          INTEGER NOT NULL REFERENCES providers(id),
  year                 INTEGER NOT NULL,
  status               TEXT NOT NULL DEFAULT 'open',
  gross_piasters       INTEGER NOT NULL DEFAULT 0,
  discount_piasters    INTEGER NOT NULL DEFAULT 0,
  patient_share_piasters INTEGER NOT NULL DEFAULT 0,
  net_piasters         INTEGER NOT NULL DEFAULT 0,
  admin_fee_piasters   INTEGER NOT NULL DEFAULT 0,
  tax_piasters         INTEGER NOT NULL DEFAULT 0,
  payable_piasters     INTEGER NOT NULL DEFAULT 0,
  paid_piasters        INTEGER NOT NULL DEFAULT 0,
  deductions_piasters  INTEGER NOT NULL DEFAULT 0,
  balance_piasters     INTEGER NOT NULL DEFAULT 0,
  claims_count         INTEGER NOT NULL DEFAULT 0,
  note                 TEXT,
  created_by           INTEGER REFERENCES users(id),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  closed_by            INTEGER REFERENCES users(id),
  closed_at            TEXT,
  UNIQUE (provider_id, year)
);

-- ===== المستحق الآلي للسداد: بيتولد لوحده لما الكليمز تقفل قرار المطالبة المجمعة =====
CREATE TABLE IF NOT EXISTS settlement_dues (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id        INTEGER NOT NULL UNIQUE REFERENCES claim_batches(id) ON DELETE CASCADE,
  provider_id     INTEGER NOT NULL REFERENCES providers(id),
  amount_piasters INTEGER NOT NULL DEFAULT 0,
  due_at          TEXT,
  status          TEXT NOT NULL DEFAULT 'due',
  paid_at         TEXT,
  paid_by         INTEGER REFERENCES users(id),
  note            TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_settlement_dues_status ON settlement_dues(status, due_at);

-- ===== استعجال السداد: مقدم الخدمة بيطلبه في اليوم الستين، وبيوصل للشبكة الطبية =====
CREATE TABLE IF NOT EXISTS settlement_escalations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id     INTEGER NOT NULL REFERENCES claim_batches(id) ON DELETE CASCADE,
  provider_id  INTEGER NOT NULL REFERENCES providers(id),
  requested_by INTEGER REFERENCES users(id),
  requested_at TEXT NOT NULL,
  overdue_days INTEGER NOT NULL DEFAULT 0,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'open',
  answered_by  INTEGER REFERENCES users(id),
  answered_at  TEXT,
  answer       TEXT
);
CREATE INDEX IF NOT EXISTS idx_settlement_escalations_status ON settlement_escalations(status, requested_at DESC);

-- فهارس أعمدة الربط والبحث: الشاشات بتفلتر بالمشترك/المقدم/الوثيقة/البرنامج
CREATE INDEX IF NOT EXISTS idx_users_provider ON users(provider_id);
CREATE INDEX IF NOT EXISTS idx_users_policy ON users(policy_id);
CREATE INDEX IF NOT EXISTS idx_users_program ON users(program_id);
CREATE INDEX IF NOT EXISTS idx_users_role_active ON users(role, active);
CREATE INDEX IF NOT EXISTS idx_users_name ON users(full_name);
CREATE INDEX IF NOT EXISTS idx_claims_provider_status ON claims(provider_id, status);
CREATE INDEX IF NOT EXISTS idx_claims_member_status ON claims(member_id, status);
CREATE INDEX IF NOT EXISTS idx_claims_created ON claims(created_at);
CREATE INDEX IF NOT EXISTS idx_price_items_provider_active ON price_list_items(provider_id, active);

-- ===== الأرصدة المخزّنة لكل مقدم: بتتحدّث مع كل حركة في نفس المعاملة =====
CREATE TABLE IF NOT EXISTS provider_balances (
  provider_id       INTEGER PRIMARY KEY REFERENCES providers(id),
  gross_piasters    INTEGER NOT NULL DEFAULT 0,
  copay_piasters    INTEGER NOT NULL DEFAULT 0,
  discount_piasters INTEGER NOT NULL DEFAULT 0,
  net_piasters      INTEGER NOT NULL DEFAULT 0,
  paid_piasters     INTEGER NOT NULL DEFAULT 0,
  notice_piasters   INTEGER NOT NULL DEFAULT 0,
  refunded_piasters INTEGER NOT NULL DEFAULT 0,
  open_due_piasters INTEGER NOT NULL DEFAULT 0,
  open_due_count    INTEGER NOT NULL DEFAULT 0,
  invoices          INTEGER NOT NULL DEFAULT 0,
  open_invoices     INTEGER NOT NULL DEFAULT 0,
  billed_piasters   INTEGER NOT NULL DEFAULT 0,
  balance_piasters  INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT
);

-- ===== عدّادات قرارات الموافقات المخزّنة: تتحدّث مع كل قرار =====
CREATE TABLE IF NOT EXISTS approval_stats (
  id               INTEGER PRIMARY KEY,
  approved_count   INTEGER NOT NULL DEFAULT 0,
  rejected_count   INTEGER NOT NULL DEFAULT 0,
  decided_count    INTEGER NOT NULL DEFAULT 0,
  decided_hours_sum REAL NOT NULL DEFAULT 0,
  updated_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_created ON approval_requests(created_at);

-- ===== تحليلات مجمّعة للشاشة الرئيسية (شهر/فئة): بتتحدث كل فترة قصيرة =====
CREATE TABLE IF NOT EXISTS claims_rollup (
  kind       TEXT NOT NULL,
  key        TEXT NOT NULL,
  claims     INTEGER NOT NULL DEFAULT 0,
  net        INTEGER NOT NULL DEFAULT 0,
  paid       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (kind, key)
);
