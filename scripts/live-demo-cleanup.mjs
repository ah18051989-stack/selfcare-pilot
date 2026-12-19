// تنظيف الداتا التجريبية: تأكيد الخدمات المتسلّمة، وإرجاع مطالبات الخدمات اللي ما اتسلّمتش كطلبات مفتوحة
import pg from 'pg';
import fs from 'fs';

const APPLY = process.argv.includes('--apply');
const db = new pg.Client({ connectionString: fs.readFileSync('/tmp/dburl.txt', 'utf8').trim(), ssl: { rejectUnauthorized: false } });
await db.connect();
const egp = (p) => (Number(p || 0) / 100).toFixed(2);

await db.query('BEGIN');

// 1) الخدمات المتسلّمة اللي المشترك ما أكدش استلامها: تتعلّم مؤكدة بوقت التسليم نفسه
const confirm = await db.query(`UPDATE approval_requests
  SET member_confirmed_at = COALESCE(delivered_at, received_at, now()::text),
      member_confirmed_by = member_id,
      updated_at = now()::text
  WHERE delivered_at IS NOT NULL AND member_confirmed_at IS NULL
  RETURNING id, service_code, member_confirmed_at`);
console.log(`1) خدمات اتعلّمت مؤكدة: ${confirm.rowCount} — ${confirm.rows.map((r) => r.service_code).join(' · ')}`);

// 2) المطالبات اللي خدمتها ما اتسلّمتش: تخرج من الدفعة وترجع مطالبة مفتوحة مستنية التنفيذ
const undelivered = (await db.query(`SELECT c.id, c.claim_no, c.batch_id, cb.batch_no, c.paid_piasters, c.status
  FROM claims c LEFT JOIN claim_batches cb ON cb.id = c.batch_id
  JOIN approval_requests ar ON ar.id = c.approval_request_id
  WHERE ar.delivered_at IS NULL AND c.batch_id IS NOT NULL ORDER BY c.id`)).rows;
console.log(`2) مطالبات خدمتها ما اتسلّمتش: ${undelivered.length} — ${undelivered.map((r) => `${r.claim_no}${r.batch_no ? ' في ' + r.batch_no : ''} (مدفوع ${egp(r.paid_piasters)})`).join(' · ')}`);

const affectedBatches = new Set();
for (const row of undelivered) {
  if (row.batch_id) affectedBatches.add(Number(row.batch_id));
  // أي دفعة دفع اتربطت بالمطالبة دي بتتعلّم مرتجعة في الملاحظة، من غير حذف
  await db.query(`UPDATE payments SET note = COALESCE(note || ' — ', '') || 'مرتجع: الخدمة ما اتسلّمتش'
                  WHERE claim_id = $1`, [row.id]);
  await db.query(`UPDATE claims SET batch_id = NULL, batch_invoice_id = NULL, batch_position = NULL, invoice_no = NULL,
                    paid_piasters = 0, status = 'received', updated_at = now()::text
                  WHERE id = $1`, [row.id]);
  await db.query(`INSERT INTO audit_events (actor_id, action, entity, entity_id, details, created_at)
                  VALUES (NULL, 'demo.claim_reopened', 'claim', $1, $2, now()::text)`,
  [row.id, `أرجعت ${row.claim_no} كطلب مفتوح: الخدمة ما اتسلّمتش${row.batch_no ? ' — كانت في ' + row.batch_no : ''}`]);
}

// 3) إعادة حساب إجماليات الدفعات المتأثرة على نسب العقد
for (const batchId of affectedBatches) {
  const b = (await db.query(`SELECT cb.*, p.admin_fee_bps, p.tax_bps FROM claim_batches cb JOIN providers p ON p.id = cb.provider_id WHERE cb.id = $1`, [batchId])).rows[0];
  const agg = (await db.query(`SELECT COUNT(*)::int AS n,
      COALESCE(SUM(COALESCE(invoice_amount_piasters, net_payable_piasters, 0)),0)::int AS gross,
      COALESCE(SUM(patient_share_piasters),0)::int AS copay,
      COALESCE(SUM(discount_piasters),0)::int AS discount,
      COALESCE(SUM(net_payable_piasters),0)::int AS net,
      COALESCE(SUM(paid_piasters),0)::int AS paid
    FROM claims WHERE batch_id = $1`, [batchId])).rows[0];
  const fee = Math.round(agg.net * Number(b.admin_fee_bps || 0) / 10000);
  const tax = Math.round(agg.net * Number(b.tax_bps || 0) / 10000);
  const payable = Math.max(0, agg.net - fee - tax);
  await db.query(`UPDATE claim_batches SET subtotal_piasters = $2, admin_fee_piasters = $3, deductions_piasters = $4,
                    net_piasters = $5, updated_at = now()::text WHERE id = $1`,
  [batchId, agg.gross, fee + tax, agg.discount + agg.copay, payable]);
  console.log(`   ${b.batch_no}: ${agg.n} مطالبة · إجمالي ${egp(agg.gross)} · صافي ${egp(agg.net)} · مستحق بعد الرسوم ${egp(payable)} · مسدد ${egp(agg.paid)}`);

  // المستحق الآلي يتظبط على الأرقام الجديدة
  const due = (await db.query('SELECT * FROM settlement_dues WHERE batch_id = $1', [batchId])).rows[0];
  if (due) {
    const amount = Math.max(0, payable - agg.paid);
    const status = amount <= 0 ? 'paid' : 'due';
    await db.query(`UPDATE settlement_dues SET amount_piasters = $2, status = $3,
                      paid_at = CASE WHEN $3 = 'paid' THEN COALESCE(paid_at, now()::text) ELSE NULL END WHERE id = $1`,
    [due.id, amount, status]);
    console.log(`   مستحق ${b.batch_no}: ${egp(amount)} — ${status}`);
  }
}

if (APPLY) { await db.query('COMMIT'); console.log('تم التنفيذ'); } else { await db.query('ROLLBACK'); console.log('معاينة بس — مفيش تغيير'); }
await db.end();
