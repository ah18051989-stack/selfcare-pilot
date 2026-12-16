// كل المبالغ بالقرش (عدد صحيح). 1 جنيه = 100 قرش.
export const BPS = 10000; // 100% = 10000 نقطة أساس (1% = 100)

const AR_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;
const AR_MAP = { '\u0660': '0', '\u0661': '1', '\u0662': '2', '\u0663': '3', '\u0664': '4', '\u0665': '5', '\u0666': '6', '\u0667': '7', '\u0668': '8', '\u0669': '9', '\u06F0': '0', '\u06F1': '1', '\u06F2': '2', '\u06F3': '3', '\u06F4': '4', '\u06F5': '5', '\u06F6': '6', '\u06F7': '7', '\u06F8': '8', '\u06F9': '9' };

// "1,200.50" أو "١٢٠٠٫٥" -> 120050 قرش. بترجع null لو المدخل مش رقم صحيح موجب.
export function parseAmountToPiasters(input) {
  if (input === null || input === undefined) return null;
  let s = String(input).trim();
  if (!s) return null;
  s = s.replace(AR_DIGITS, (d) => AR_MAP[d]);
  s = s.replace(/\u066B/g, '.').replace(/\u066C/g, '');
  s = s.replace(/[,\s\u00A0]/g, '').replace(/[٠-٩]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const piasters = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isSafeInteger(piasters) || piasters <= 0) return null;
  return piasters;
}

export function formatEGP(piasters) {
  const n = Number(piasters || 0) / 100;
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '\u00A0ج.م';
}

export function formatPct(bps) {
  const n = Number(bps || 0) / 100;
  return (Number.isInteger(n) ? n.toString() : n.toFixed(2)) + '%';
}

const roundBps = (amount, bps) => Math.round((amount * bps) / BPS);

// حساب المطالبة - القواعد مكتوبة بالتفصيل في README
// billable = أقل من (قيمة الفاتورة، سعر التعاقد)   -> الفرق = خصم التعاقد
// مصاريف إدارية = billable × نسبة المصاريف
// تحمل المريض = billable × نسبة التحمل، بحد أقصى سقف التحمل للوثيقة
// صافي الوثيقة = billable − المصاريف الإدارية − تحمل المريض
export function computeClaim({ invoicePiasters, contractPricePiasters, patientShareBps, patientShareCapPiasters, adminFeeBps }) {
  const billable = Math.min(invoicePiasters, contractPricePiasters);
  const discount = invoicePiasters - billable;
  const adminFee = roundBps(billable, adminFeeBps);
  const shareUncapped = roundBps(billable, patientShareBps);
  const patientShare = patientShareCapPiasters === null || patientShareCapPiasters === undefined
    ? shareUncapped
    : Math.min(shareUncapped, patientShareCapPiasters);
  const netPayable = Math.max(0, billable - adminFee - patientShare);
  return { billable, discount, adminFee, patientShare, netPayable, shareUncapped, capped: patientShare < shareUncapped };
}

// "20" أو "20.5" -> 2000 أو 2050 نقطة أساس. null لو خارج النطاق 0-100.
export function parsePercentToBps(input) {
  const s = String(input ?? '').replace(/\u066B/g, '.').replace(',', '.').trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 100);
}
