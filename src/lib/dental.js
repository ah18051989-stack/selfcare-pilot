// ===== الأسنان =====
// كل إجراء أسنان بيتسجل على سن واحد بترقيم FDI (11-48)، والسن مايتعالجش مرتين:
// سن اتخلع خلاص مينفعش يتعمله حشو أو عصب، وسن عليه إجراء شغّال مينفعش يتضاف له إجراء تاني.
import { q } from '../db/index.js';

// FDI: 4 أرباع × 8 أسنان
export const FDI_TEETH = [
  ...[1, 2, 3, 4].flatMap((quadrant) => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => quadrant * 10 + n)),
];

export const isFdiTooth = (value) => FDI_TEETH.includes(Number(value));

// أسماء الأسنان بالعربي والإنجليزي للعرض
export const TOOTH_NAME = {
  1: 'central incisor', 2: 'lateral incisor', 3: 'canine', 4: 'first premolar',
  5: 'second premolar', 6: 'first molar', 7: 'second molar', 8: 'third molar',
};

export const toothLabel = (fdi) => {
  const n = Number(fdi);
  const position = n % 10;
  return `${n} — ${TOOTH_NAME[position] || ''}`.trim();
};

// الإجراءات اللي بتقفل السن خلاص
export const TERMINAL_PROCEDURES = ['EXT']; // خلع

export const PROCEDURE_LABEL = {
  FILL: 'Filling',
  EXT: 'Extraction',
  RCT: 'Root canal',
  CROWN: 'Crown',
  CLEAN: 'Cleaning',
  XRAY: 'Dental X-ray',
};

// إجراءات السن النشطة (مطلوبة أو موافَق عليها أو مكتملة)
export function toothHistory(db, memberId, toothFdi) {
  return q.all(db, `SELECT * FROM tooth_procedures
    WHERE member_id = ? AND tooth_fdi = ? AND status IN ('requested','approved','completed')
    ORDER BY id`, memberId, toothFdi);
}

// هل السن ده مينفعش يتعالج تاني؟ بيرجع سبب الرفض أو null
export function toothConflict(db, memberId, toothFdi, procedureCode) {
  const history = toothHistory(db, memberId, toothFdi);
  const extracted = history.find((h) => h.procedure_code === 'EXT' && h.status !== 'cancelled');
  if (extracted) return { reason: 'extracted', row: extracted };
  const active = history.find((h) => h.status !== 'completed');
  if (active) return { reason: 'active', row: active };
  const sameDone = history.find((h) => h.procedure_code === procedureCode && h.status === 'completed');
  if (sameDone) return { reason: 'already_done', row: sameDone };
  return null;
}

// تسجيل إجراء على سن
export function recordToothProcedure(db, {
  memberId, visitId = null, approvalRequestId = null, toothFdi, procedureCode,
  status = 'requested', createdBy = null, note = null,
}) {
  if (!isFdiTooth(toothFdi)) throw new Error('invalid_tooth');
  const ins = q.run(db, `INSERT INTO tooth_procedures
    (member_id, visit_id, approval_request_id, tooth_fdi, procedure_code, status, note, created_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`,
  memberId, visitId, approvalRequestId, Number(toothFdi), procedureCode, status, note, createdBy,
  new Date().toISOString());
  return ins.lastId;
}

// عند التنفيذ: الإجراء بيتقفل على السن
export function completeToothProcedure(db, { approvalRequestId, performedBy }) {
  const row = q.get(db, 'SELECT * FROM tooth_procedures WHERE approval_request_id = ?', approvalRequestId);
  if (!row) return null;
  q.run(db, `UPDATE tooth_procedures SET status = 'completed', performed_by = ?, performed_at = ? WHERE id = ?`,
    performedBy, new Date().toISOString(), row.id);
  return row;
}

// خريطة أسنان المشترك: كل سن وحالته
export function toothChart(db, memberId) {
  const rows = q.all(db, `SELECT * FROM tooth_procedures WHERE member_id = ?
    AND status IN ('requested','approved','completed') ORDER BY tooth_fdi, id`, memberId);
  const byTooth = {};
  for (const r of rows) {
    byTooth[r.tooth_fdi] = byTooth[r.tooth_fdi] || [];
    byTooth[r.tooth_fdi].push(r);
  }
  return FDI_TEETH.map((fdi) => {
    const history = byTooth[fdi] || [];
    const extracted = history.some((h) => h.procedure_code === 'EXT');
    const active = history.some((h) => h.status !== 'completed');
    return {
      fdi, history,
      state: extracted ? 'extracted' : active ? 'in_progress' : history.length ? 'treated' : 'healthy',
      blocked: extracted || active,
    };
  });
}
