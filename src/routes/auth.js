import { msgFor, normalizeLocale, LOCALE_COOKIE, LOCALES } from '../i18n/index.js';
import express from 'express';
import { q } from '../db/index.js';
import {
  verifyPassword, createSession, destroySession, sessionCookie, clearCookie,
  loginBlocked, recordLoginFail, resetLoginFails, ROLE_HOME, COOKIE_NAME,
} from '../lib/auth.js';
import { audit } from '../lib/notify.js';
import { homeFor } from '../lib/perms.js';

const oneOfCode = (value) => {
  const code = String(value || '').toLowerCase();
  return LOCALES.includes(code) ? code : 'ar';
};

const safeNext = (next, user) => {
  const n = String(next || '');
  if (n.startsWith('/') && !n.startsWith('//')) return n;
  return homeFor(user, ROLE_HOME[user.role] || '/');
};

export default function authRoutes(db, config) {
  const r = express.Router();

  r.get('/', (req, res) => {
    if (!req.user) return res.redirect(302, '/login');
    res.redirect(302, homeFor(req.user, ROLE_HOME[req.user.role] || '/login'));
  });

  // Language for the signed-out pages: the choice is kept in a cookie for a year.
  r.get('/lang/:code', (req, res) => {
    const code = normalizeLocale(oneOfCode(req.params.code));
    const back = String(req.query.next || '');
    const target = back.startsWith('/') && !back.startsWith('//') ? back : '/login';
    res.setHeader('Set-Cookie', `${LOCALE_COOKIE}=${code}; Path=/; Max-Age=31536000; SameSite=Lax`);
    res.redirect(302, target);
  });

  r.get('/login', (req, res) => {
    if (req.user) return res.redirect(302, homeFor(req.user, ROLE_HOME[req.user.role]));
    res.render('login', {
      title: 'Sign in',
      error: null,
      email: '',
      signedOut: String(req.query.signedout || '') === '1',
      next: String(req.query.next || ''),
    });
  });

  r.post('/login', async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const next = String(req.body.next || '');
    const key = `${req.ip}|${email}`;

    const blockedFor = loginBlocked(key);
    if (blockedFor) {
      return res.status(429).render('login', {
        title: 'Sign in',
        error: msgFor(req)('Too many failed attempts. Try again in {minutes} minute(s).', { minutes: blockedFor }),
        email, next,
      });
    }

    const user = q.get(db, 'SELECT * FROM users WHERE email = ?', email);
    const passwordOk = Boolean(user && password && (await verifyPassword(password, user.password_hash)));
    // Right password on a stopped account: say so, instead of pretending the password was wrong.
    if (user && passwordOk && user.active !== 1) {
      recordLoginFail(key);
      audit(db, user.id, 'login.blocked', 'user', user.id, { email, reason: 'inactive' });
      return res.status(403).render('login', {
        title: 'Sign in',
        error: msgFor(req)('Your account is suspended. Contact the platform administrator.'),
        email, next,
      });
    }
    const ok = Boolean(user && user.active === 1 && passwordOk);
    if (!ok) {
      recordLoginFail(key);
      audit(db, user ? user.id : null, 'login.failed', 'user', user ? user.id : null, { email });
      return res.status(401).render('login', {
        title: 'Sign in',
        error: msgFor(req)('The email address or password is not correct.'),
        email, next,
      });
    }

    resetLoginFails(key);
    const session = createSession(db, user.id, config.sessionTtlHours);
    res.setHeader('Set-Cookie', sessionCookie(session.token, session.expires, config.cookieSecure));
    audit(db, user.id, 'login.success', 'user', user.id, { role: user.role });
    res.redirect(302, safeNext(next, user));
  });

  r.post('/logout', (req, res) => {
    const raw = (req.headers.cookie || '').split(';').map((p) => p.trim())
      .find((p) => p.startsWith(COOKIE_NAME + '='));
    if (raw) destroySession(db, decodeURIComponent(raw.slice(COOKIE_NAME.length + 1)));
    if (req.user) audit(db, req.user.id, 'logout', 'user', req.user.id, null);
    res.setHeader('Set-Cookie', clearCookie(config.cookieSecure));
    res.redirect(302, '/login?signedout=1');
  });

  return r;
}
