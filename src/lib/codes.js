import { q } from '../db/index.js';

// أكواد المنظومة: كود الكشف (VIS)، كود الخدمة/الموافقة (SVC)، باتش المطالبات (BT)
export const yearOf = () => String(new Date().getFullYear());

export function nextCode(db, { table, column, prefix, pad = 4 }) {
  const row = q.get(db, `SELECT ${column} AS c FROM ${table}
                         WHERE ${column} LIKE ? ORDER BY id DESC LIMIT 1`, `${prefix}-${yearOf()}-%`);
  let n = 1;
  const m = row && row.c ? String(row.c).match(/(\d+)$/) : null;
  if (m) n = Number(m[1]) + 1;
  return `${prefix}-${yearOf()}-${String(n).padStart(pad, '0')}`;
}

export const nextVisitNo = (db) => nextCode(db, { table: 'visits', column: 'visit_no', prefix: 'VIS' });
export const nextServiceCode = (db) => nextCode(db, { table: 'approval_requests', column: 'service_code', prefix: 'SVC' });
export const nextBatchNo = (db) => nextCode(db, { table: 'claim_batches', column: 'batch_no', prefix: 'BT' });

// رقم الإنفويس = كود الباتش + ترتيب الخدمة في الباتش
export const invoiceNoFor = (batchNo, position) => `${batchNo}-${String(position).padStart(2, '0')}`;
