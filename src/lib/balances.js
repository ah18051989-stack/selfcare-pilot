// ===== الأرصدة المخزّنة للمقدمين =====
// الرصيد بيتحسب من الحركات ويتخزن في provider_balances، وبيتحدّث في نفس المعاملة بتاعة الحركة.
// الحساب على الطاير (providerDues) بيفضل موجود كمرجع للمطابقة، وأمر إعادة البناء بيقارن الاتنين.
import { q } from '../db/index.js';
import { audit } from './notify.js';

const SUM_SQL = (where) => `SELECT
      COALESCE(SUM(COALESCE(c.invoice_amount_piasters, c.net_payable_piasters, 0)), 0) AS gross,
      COALESCE(SUM(c.patient_share_piasters), 0) AS copay,
      COALESCE(SUM(c.discount_piasters), 0) AS discount,
      COALESCE(SUM(c.net_payable_piasters), 0) AS net,
      COALESCE(SUM(c.paid_piasters), 0) AS paid,
      COALESCE(SUM(CASE WHEN c.status IN ('received','calculated','partially_paid') THEN 1 ELSE 0 END), 0) AS open_invoices,
      COALESCE(SUM(CASE WHEN c.status IN ('paid','partially_paid') THEN COALESCE(c.net_payable_piasters, 0) ELSE 0 END), 0) AS billed,
      COUNT(*) AS invoices
    FROM claims c WHERE c.status <> 'rejected'${where}`;

const DED_SQL = (where) => `SELECT
      COALESCE(SUM(CASE WHEN status = 'upheld' THEN amount_piasters
                        WHEN status = 'partially_refunded' THEN amount_piasters - COALESCE(refund_piasters, 0)
                        ELSE 0 END), 0) AS notice,
      COALESCE(SUM(CASE WHEN status = 'refunded' THEN amount_piasters
                        WHEN status = 'partially_refunded' THEN COALESCE(refund_piasters, 0)
                        ELSE 0 END), 0) AS refunded
    FROM claim_deductions${where}`;

const DUE_SQL = (where) => `SELECT COALESCE(SUM(amount_piasters), 0) AS amount, COUNT(*) AS n
    FROM settlement_dues WHERE status = 'due'${where}`;

// الأرقام الحقيقية من الحركات لمقدم واحد
export function computeProviderBalance(db, providerId) {
  const sums = q.get(db, SUM_SQL(' AND c.provider_id = ?'), providerId) || {};
  const ded = q.get(db, DED_SQL(' WHERE provider_id = ?'), providerId) || {};
  const due = q.get(db, DUE_SQL(' AND provider_id = ?'), providerId) || {};
  const net = Number(sums.net || 0);
  const paid = Number(sums.paid || 0);
  const notice = Number(ded.notice || 0);
  return {
    gross: Number(sums.gross || 0),
    copay: Number(sums.copay || 0),
    discount: Number(sums.discount || 0),
    net,
    paid,
    notice,
    refunded: Number(ded.refunded || 0),
    invoices: Number(sums.invoices || 0),
    openInvoices: Number(sums.open_invoices || 0),
    billed: Number(sums.billed || 0),
    openDue: Number(due.amount || 0),
    openDueCount: Number(due.n || 0),
    balance: net - notice - paid,
  };
}

export function storedBalance(db, providerId) {
  return q.get(db, 'SELECT * FROM provider_balances WHERE provider_id = ?', providerId) || null;
}

// تحديث رصيد مقدم واحد جوه المعاملة الحالية (مش بيفتح معاملة جديدة)
export function refreshProviderBalance(db, providerId, opts = {}) {
  const pid = Number(providerId);
  if (!pid) return null;
  const now = computeProviderBalance(db, pid);
  const before = storedBalance(db, pid);
  const same = before
    && Number(before.net_piasters) === now.net
    && Number(before.paid_piasters) === now.paid
    && Number(before.notice_piasters) === now.notice
    && Number(before.open_due_piasters) === now.openDue
    && Number(before.invoices) === now.invoices
    && Number(before.open_invoices) === now.openInvoices
    && Number(before.billed_piasters) === now.billed;
  if (same) return before;
  if (before) {
    q.run(db, `UPDATE provider_balances SET gross_piasters = ?, copay_piasters = ?, discount_piasters = ?,
        net_piasters = ?, paid_piasters = ?, notice_piasters = ?, refunded_piasters = ?,
        open_due_piasters = ?, open_due_count = ?, invoices = ?, open_invoices = ?, billed_piasters = ?,
        balance_piasters = ?, updated_at = ?
      WHERE provider_id = ?`,
    now.gross, now.copay, now.discount, now.net, now.paid, now.notice, now.refunded,
    now.openDue, now.openDueCount, now.invoices, now.openInvoices, now.billed, now.balance, new Date().toISOString(), pid);
  } else {
    q.run(db, `INSERT INTO provider_balances (provider_id, gross_piasters, copay_piasters, discount_piasters,
        net_piasters, paid_piasters, notice_piasters, refunded_piasters, open_due_piasters, open_due_count,
        invoices, open_invoices, billed_piasters, balance_piasters, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    pid, now.gross, now.copay, now.discount, now.net, now.paid, now.notice, now.refunded,
    now.openDue, now.openDueCount, now.invoices, now.openInvoices, now.billed, now.balance, new Date().toISOString());
  }
  // سجل تدقيق لأي تغيير في رصيد
  if (opts.audit !== false) {
    audit(db, opts.actorId || null, 'provider.balance_updated', 'provider', pid, {
      before: before ? { net: Number(before.net_piasters), paid: Number(before.paid_piasters), notice: Number(before.notice_piasters), balance: Number(before.balance_piasters) } : null,
      after: { net: now.net, paid: now.paid, notice: now.notice, balance: now.balance },
      reason: opts.reason || 'movement',
    });
  }
  return storedBalance(db, pid);
}

// إعادة حساب كل الأرصدة + مطابقة مع الحساب على الطاير
export function rebuildProviderBalances(db, opts = {}) {
  const ids = q.all(db, 'SELECT id FROM providers ORDER BY id').map((r) => Number(r.id));
  let changed = 0; const mismatches = [];
  for (const pid of ids) {
    const before = storedBalance(db, pid);
    const after = refreshProviderBalance(db, pid, { actorId: opts.actorId, reason: opts.reason || 'rebuild', audit: Boolean(opts.audit) });
    if (!before || Number(before.balance_piasters) !== Number(after.balance_piasters)) changed += 1;
    const computed = computeProviderBalance(db, pid);
    if (Number(after.balance_piasters) !== computed.balance
      || Number(after.net_piasters) !== computed.net
      || Number(after.paid_piasters) !== computed.paid
      || Number(after.notice_piasters) !== computed.notice) {
      mismatches.push({ providerId: pid, stored: Number(after.balance_piasters), computed: computed.balance });
    }
  }
  return { providers: ids.length, changed, mismatches };
}

// ===== عدّادات قرارات الموافقات =====
export function bumpApprovalStats(db, hours, decision) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h < 0) return;
  const approved = decision === 'approved' ? 1 : 0;
  const rejected = decision === 'rejected' ? 1 : 0;
  const row = q.get(db, 'SELECT * FROM approval_stats WHERE id = 1');
  if (!row) {
    q.run(db, `INSERT INTO approval_stats (id, approved_count, rejected_count, decided_count, decided_hours_sum, updated_at)
      VALUES (1, ?, ?, 1, ?, ?)`, approved, rejected, h, new Date().toISOString());
  } else {
    q.run(db, `UPDATE approval_stats SET approved_count = approved_count + ?, rejected_count = rejected_count + ?,
      decided_count = decided_count + 1, decided_hours_sum = decided_hours_sum + ?, updated_at = ? WHERE id = 1`,
    approved, rejected, h, new Date().toISOString());
  }
}

export function approvalStats(db) {
  return q.get(db, 'SELECT * FROM approval_stats WHERE id = 1') || { decided_count: 0, decided_hours_sum: 0 };
}

// إعادة بناء العدّادات من الجدول + مطابقة مع الحساب المباشر
export function rebuildApprovalStats(db) {
  const exact = q.get(db, `SELECT COUNT(*) AS n,
      SUM((julianday(decided_at) - julianday(created_at)) * 24) AS hours
    FROM approval_requests
    WHERE decided_at IS NOT NULL AND created_at IS NOT NULL
      AND julianday(decided_at) >= julianday(created_at)`);
  const n = Number(exact?.n || 0); const hours = Number(exact?.hours || 0);
  const byStatus = q.all(db, 'SELECT status, COUNT(*) AS n FROM approval_requests GROUP BY status');
  const counts = new Map(byStatus.map((r) => [String(r.status), Number(r.n)]));
  const approved = counts.get('approved') || 0; const rejected = counts.get('rejected') || 0;
  const before = approvalStats(db);
  q.run(db, `INSERT INTO approval_stats (id, approved_count, rejected_count, decided_count, decided_hours_sum, updated_at) VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET approved_count = excluded.approved_count, rejected_count = excluded.rejected_count,
      decided_count = excluded.decided_count, decided_hours_sum = excluded.decided_hours_sum, updated_at = excluded.updated_at`,
  approved, rejected, n, hours, new Date().toISOString());
  return {
    before: { count: Number(before.decided_count || 0), hours: Number(before.decided_hours_sum || 0) },
    exact: { count: n, hours },
    match: Number(before.decided_count || 0) === n && Math.abs(Number(before.decided_hours_sum || 0) - hours) < 0.001,
  };
}

// ===== تحليلات مجمّعة (شهر/فئة) للشاشة الرئيسية =====
export function refreshAnalytics(db) {
  const at = new Date().toISOString();
  const months = q.all(db, `SELECT substr(c.created_at, 1, 7) AS ym, COUNT(*) AS claims,
      COALESCE(SUM(c.net_payable_piasters), 0) AS net, COALESCE(SUM(c.paid_piasters), 0) AS paid
    FROM claims c WHERE c.status <> 'rejected' GROUP BY ym`);
  const cats = q.all(db, `SELECT s.category AS cat, COUNT(*) AS claims,
      COALESCE(SUM(c.net_payable_piasters), 0) AS net, COALESCE(SUM(c.paid_piasters), 0) AS paid
    FROM claims c JOIN services s ON s.id = c.service_id WHERE c.status <> 'rejected' GROUP BY s.category`);
  q.run(db, "DELETE FROM claims_rollup WHERE kind IN ('month','category')");
  for (const row of months) q.run(db, "INSERT INTO claims_rollup (kind, key, claims, net, paid, updated_at) VALUES ('month', ?,?,?,?,?)", String(row.ym), Number(row.claims), Number(row.net), Number(row.paid), at);
  for (const row of cats) q.run(db, "INSERT INTO claims_rollup (kind, key, claims, net, paid, updated_at) VALUES ('category', ?,?,?,?,?)", String(row.cat), Number(row.claims), Number(row.net), Number(row.paid), at);
  return { months: months.length, categories: cats.length };
}

export function analytics(db, maxAgeMs = 300000) {
  const row = q.get(db, "SELECT updated_at FROM claims_rollup WHERE kind = 'month' LIMIT 1");
  const age = row ? Date.now() - new Date(row.updated_at).getTime() : Infinity;
  if (!row || age > maxAgeMs) refreshAnalytics(db);
  return {
    months: q.all(db, "SELECT * FROM claims_rollup WHERE kind = 'month' ORDER BY key DESC LIMIT 6").reverse(),
    categories: q.all(db, "SELECT * FROM claims_rollup WHERE kind = 'category' ORDER BY net DESC LIMIT 6"),
  };
}
