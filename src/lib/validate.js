export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function text(value, { field, required = true, max = 1000, min = 0 } = {}) {
  const s = String(value ?? '').trim();
  if (!s) {
    if (required) throw new HttpError(400, `The field "${field}" is required.`);
    return '';
  }
  if (s.length < min) throw new HttpError(400, `The field "${field}" is too short.`);
  if (s.length > max) throw new HttpError(400, `The field "${field}" is longer than ${max} characters.`);
  return s;
}

export function id(value, { field = 'ID' } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${field} is not valid.`);
  return n;
}

export function oneOf(value, allowed, { field }) {
  const s = String(value ?? '');
  if (!allowed.includes(s)) throw new HttpError(400, `The selected value for "${field}" is not allowed.`);
  return s;
}

export function email(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) throw new HttpError(400, 'The email address is not valid.');
  if (s.length > 190) throw new HttpError(400, 'The email address is too long.');
  return s;
}

// Internal return path only (prevents open redirect)
export function safeBack(value, fallback = '/') {
  const s = String(value || '').trim();
  if (s.startsWith('/') && !s.startsWith('//') && !s.includes('\\')) return s;
  return fallback;
}

// Safe JSON for printing inside <script type="application/json"> (prevents tag break-out)
export const jsonForScript = (value) => JSON.stringify(value)
  .replace(/</g, '\\u003c')
  .replace(/>/g, '\\u003e')
  .replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

export function password(value) {
  const s = String(value ?? '');
  if (s.length < 8) throw new HttpError(400, 'The password must be at least 8 characters.');
  if (s.length > 200) throw new HttpError(400, 'The password is too long.');
  return s;
}
