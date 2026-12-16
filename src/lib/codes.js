import { q } from '../db/index.js';

// أكواد المنظومة: كود الكشف (VIS)، كود الخدمة/الموافقة (SVC)، باتش المطالبات (BT)
export const yearOf = () => String(new Date().getFullYear());

export function nextCode(db, { table, column, prefix, pad = 4 }) {
  // بناخد أعلى رقم مستخدم فعلًا (مش آخر صف)، عشان الترتيب أو الحذف ما يعملوش تكرار
  const rows = q.all(db, `SELECT ${column} AS c FROM ${table} WHERE ${column} LIKE ?`, `${prefix}-${yearOf()}-%`);
  let max = 0;
  for (const row of rows) {
    const m = String(row.c || '').match(/(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${yearOf()}-${String(max + 1).padStart(pad, '0')}`;
}

export const nextVisitNo = (db) => nextCode(db, { table: 'visits', column: 'visit_no', prefix: 'VIS' });
export const nextServiceCode = (db) => nextCode(db, { table: 'approval_requests', column: 'service_code', prefix: 'SVC' });
export const nextBatchNo = (db) => nextCode(db, { table: 'claim_batches', column: 'batch_no', prefix: 'BT' });

// رقم الإنفويس = كود الباتش + ترتيب الخدمة في الباتش
export const invoiceNoFor = (batchNo, position) => `${batchNo}-${String(position).padStart(2, '0')}`;
