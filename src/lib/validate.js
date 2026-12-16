export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function text(value, { field, required = true, max = 1000, min = 0 } = {}) {
  const s = String(value ?? '').trim();
  if (!s) {
    if (required) throw new HttpError(400, `الحقل «${field}» مطلوب.`);
    return '';
  }
  if (s.length < min) throw new HttpError(400, `الحقل «${field}» قصير جدًا.`);
  if (s.length > max) throw new HttpError(400, `الحقل «${field}» أطول من ${max} حرف.`);
  return s;
}

export function id(value, { field = 'المعرّف' } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${field} غير صحيح.`);
  return n;
}

export function oneOf(value, allowed, { field }) {
  const s = String(value ?? '');
  if (!allowed.includes(s)) throw new HttpError(400, `القيمة المختارة في «${field}» غير مسموحة.`);
  return s;
}

export function email(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) throw new HttpError(400, 'البريد الإلكتروني غير صحيح.');
  if (s.length > 190) throw new HttpError(400, 'البريد الإلكتروني طويل جدًا.');
  return s;
}

export function password(value) {
  const s = String(value ?? '');
  if (s.length < 8) throw new HttpError(400, 'كلمة المرور لازم 8 أحرف على الأقل.');
  if (s.length > 200) throw new HttpError(400, 'كلمة المرور طويلة جدًا.');
  return s;
}
