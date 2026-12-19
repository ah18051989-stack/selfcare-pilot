import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { q } from '../db/index.js';
import { makeMsg, localeOf } from '../i18n/index.js';
import { nowIso } from './dates.js';

export const ROLES = ['admin', 'approvals', 'claims', 'member', 'provider'];

export const ROLE_LABEL = {
  admin: 'Administrator',
  approvals: 'Approvals',
  claims: 'Claims',
  member: 'Member',
  provider: 'Provider',
  policy_owner: 'Policy Owner',
};

export const ROLE_HOME = {
  admin: '/admin',
  approvals: '/approvals',
  claims: '/claims',
  member: '/member',
  provider: '/portal',
  policy_owner: '/policy',
};

const BCRYPT_ROUNDS = 10;

export const hashPassword = (plain) => bcrypt.hash(String(plain), BCRYPT_ROUNDS);
export const verifyPassword = (plain, hash) => bcrypt.compare(String(plain), String(hash));

// A secret key mixed into the token fingerprint (so a token leaked from the database is useless alone)
let pepper = crypto.randomBytes(32).toString('hex');
export function setSessionSecret(secret) {
  if (secret && String(secret).length >= 16) pepper = String(secret);
}
const sha256 = (s) => crypto.createHash('sha256').update(pepper + ':' + s).digest('hex');
export const newToken = () => crypto.randomBytes(32).toString('base64url');

export const COOKIE_NAME = 'sc_session';
export const ACT_AS_COOKIE = 'sc_act_as';

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export function createSession(db, userId, ttlHours) {
  const token = newToken();
  const csrf = newToken();
  const expires = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
  q.run(db, 'INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES (?,?,?,?)',
    sha256(token), userId, csrf, expires);
  q.run(db, 'DELETE FROM sessions WHERE expires_at < ?', nowIso());
  return { token, csrf, expires };
}

export function destroySession(db, token) {
  if (token) q.run(db, 'DELETE FROM sessions WHERE token_hash = ?', sha256(token));
}

export function sessionCookie(token, expires, secure) {
  const maxAge = Math.max(0, Math.floor((new Date(expires).getTime() - Date.now()) / 1000));
  const bits = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`,
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export const clearCookie = (secure) =>
  [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0', secure ? 'Secure' : ''].filter(Boolean).join('; ');

// A simple limit on failed sign-in attempts (in memory — enough for the pilot)
const attempts = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 6;

export function loginBlocked(key) {
  const rec = attempts.get(key);
  if (!rec) return 0;
  if (Date.now() - rec.first > WINDOW_MS) { attempts.delete(key); return 0; }
  return rec.count >= MAX_FAILS ? Math.ceil((WINDOW_MS - (Date.now() - rec.first)) / 60000) : 0;
}

export function recordLoginFail(key) {
  const rec = attempts.get(key);
  if (!rec || Date.now() - rec.first > WINDOW_MS) attempts.set(key, { count: 1, first: Date.now() });
  else rec.count += 1;
}

export function resetLoginFails(key) { attempts.delete(key); }

// Middleware: loads the user and session on every request
export function attachUser(db, config) {
  return (req, res, next) => {
    req.user = null;
    req.sessionRow = null;
    const token = readCookie(req, COOKIE_NAME);
    if (token) {
      const row = q.get(db, `SELECT s.token_hash, s.csrf_token, s.flash, s.expires_at, s.last_seen_at,
                                  u.id, u.email, u.full_name, u.role, u.employee_no, u.active, u.provider_id, u.permissions,
                                  u.policy_id, u.gender, u.locale, u.show_coverage_limits,
                                  p.name AS provider_name, p.type AS provider_type
                           FROM sessions s JOIN users u ON u.id = s.user_id
                           LEFT JOIN providers p ON p.id = u.provider_id
                           WHERE s.token_hash = ?`, sha256(token));
      if (row && row.active && new Date(row.expires_at).getTime() > Date.now()) {
        req.user = {
          id: row.id, email: row.email, full_name: row.full_name, role: row.role,
          employee_no: row.employee_no, provider_id: row.provider_id,
          policy_id: row.policy_id, gender: row.gender, locale: row.locale || 'en',
          show_coverage_limits: Number(row.show_coverage_limits) || 0,
          provider_name: row.provider_name, provider_type: row.provider_type,
          permissions: row.permissions,
        };
        req.sessionRow = { tokenHash: row.token_hash, csrf: row.csrf_token, flash: row.flash };
        const lastSeen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
        if (!lastSeen || Date.now() - lastSeen > 60000) {
          q.run(db, 'UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', nowIso(), row.token_hash);
        }
      } else if (row) {
        q.run(db, 'DELETE FROM sessions WHERE token_hash = ?', row.token_hash);
        res.setHeader('Set-Cookie', clearCookie(config.cookieSecure));
      }
    }
    // Admin testing aid: an administrator can act as any provider so every
    // provider-side screen and create button can be exercised from one login.
    if (req.user && req.user.role === 'admin') {
      const rawAs = readCookie(req, ACT_AS_COOKIE);
      const pid = rawAs ? Number(rawAs) : 0;
      if (pid) {
        const pv = q.get(db, 'SELECT id, name, type FROM providers WHERE id = ?', pid);
        if (pv) {
          req.user = { ...req.user, provider_id: pv.id, provider_name: pv.name, provider_type: pv.type, acting_as: true };
        }
      }
    }
    res.locals.user = req.user;
    res.locals.csrf = req.sessionRow ? req.sessionRow.csrf : '';
    res.locals.currentPath = req.path;
    next();
  };
}

export function requireAuth(req, res, next) {
  if (!req.user) {
    const back = encodeURIComponent(req.originalUrl || '/');
    return res.redirect(302, `/login?next=${back}`);
  }
  next();
}

export function requireProvider(req, res, next) {
  if (!req.user) return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl || '/')}`);
  if (req.user.role !== 'provider' && !(req.user.role === 'admin' && req.user.acting_as)) {
    return res.status(403).render('error', { title: 'Not allowed', code: 403, message: 'This page is for providers only.' });
  }
  if (!req.user.provider_id) {
    return res.status(403).render('error', {
      title: 'Account not linked', code: 403,
      message: 'Your account is not linked to a provider. Contact the system administrator.',
    });
  }
  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl || '/')}`);
    if (!roles.includes(req.user.role)) {
      return res.status(403).render('error', { title: 'Not allowed', code: 403, message: 'This page is not within your role permissions.' });
    }
    next();
  };
}

// CSRF protection for every form (POST)
export function csrfProtection(req, res, next) {
  if (req.method !== 'POST') return next();
  // The sign-in screen has no session yet and is protected by the attempt limit plus SameSite=Lax
  if (!req.sessionRow) return next();
  const sent = String(req.body?._csrf || req.get('x-csrf-token') || '');
  const expected = req.sessionRow?.csrf || '';
  if (!expected || sent.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(expected))) {
    return res.status(403).render('error', { title: 'Request rejected', code: 403, message: 'The form has expired. Go back and try again.' });
  }
  next();
}

export function setFlash(db, req, message, type = 'ok') {
  // رسائل الفلاش بتتخزن مترجمة بلغة المستخدم الحالية (ولو مفيش ترجمة تفضل إنجليزي)
  const message2 = typeof message === 'string' ? makeMsg(localeOf(req.user))(message) : message;
  const value = JSON.stringify({ type, message: message2 });
  q.run(db, 'UPDATE sessions SET flash = ? WHERE token_hash = ?', value, req.sessionRow.tokenHash);
}

export function takeFlash(db, req, res) {
  if (!req.sessionRow) { res.locals.flash = null; return; }
  const raw = req.sessionRow.flash;
  res.locals.flash = null;
  if (raw) {
    try { res.locals.flash = JSON.parse(raw); } catch { /* ignore */ }
    q.run(db, 'UPDATE sessions SET flash = NULL WHERE token_hash = ?', req.sessionRow.tokenHash);
    req.sessionRow.flash = null;
  }
}
