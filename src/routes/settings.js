import express from 'express';
import { q } from '../db/index.js';
import { requireAuth, setFlash, hashPassword, verifyPassword } from '../lib/auth.js';
import { text, oneOf, password as passwordV, HttpError } from '../lib/validate.js';
import { audit } from '../lib/notify.js';
import { normalizeLocale, LOCALES, LOCALE_LABEL } from '../i18n/index.js';

// ===== Account settings: name, password and interface language =====
export default function settingsRoutes(db) {
  const r = express.Router();
  r.use('/settings', requireAuth);


  r.get('/settings', (req, res) => {
    res.render('settings', { title: res.locals.t('settings.title'), LOCALE_LABEL });
  });

  r.post('/settings/profile', (req, res) => {
    const fullName = text(req.body.full_name, { field: res.locals.t('settings.full_name'), max: 120, min: 3 });
    q.run(db, 'UPDATE users SET full_name = ? WHERE id = ?', fullName, req.user.id);
    audit(db, req.user.id, 'user.profile_updated', 'user', req.user.id, { full_name: fullName });
    setFlash(db, req, res.locals.t('settings.flash_name'));
    res.redirect(303, '/settings');
  });

  r.post('/settings/password', async (req, res) => {
    const current = String(req.body.current_password || '');
    const next = String(req.body.new_password || '');
    const confirm = String(req.body.confirm_password || '');
    const row = q.get(db, 'SELECT password_hash FROM users WHERE id = ?', req.user.id);
    if (!row || !(await verifyPassword(current, row.password_hash))) {
      setFlash(db, req, res.locals.t('settings.err_current'), 'error');
      return res.redirect(303, '/settings');
    }
    if (next !== confirm) {
      setFlash(db, req, res.locals.t('settings.err_match'), 'error');
      return res.redirect(303, '/settings');
    }
    let strong;
    try {
      strong = passwordV(next);
    } catch {
      setFlash(db, req, res.locals.t('settings.err_short'), 'error');
      return res.redirect(303, '/settings');
    }
    q.run(db, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(strong), req.user.id);
    audit(db, req.user.id, 'user.password_changed', 'user', req.user.id, null);
    setFlash(db, req, res.locals.t('settings.flash_password'));
    res.redirect(303, '/settings');
  });

  r.post('/settings/language', (req, res) => {
    const locale = normalizeLocale(oneOf(req.body.locale, LOCALES, { field: 'language' }));
    q.run(db, 'UPDATE users SET locale = ? WHERE id = ?', locale, req.user.id);
    audit(db, req.user.id, 'user.locale_changed', 'user', req.user.id, { locale });
    const flash = locale === 'ar' ? 'تم تحديث لغة الواجهة.' : 'The interface language was updated.';
    setFlash(db, req, flash);
    const target = String(req.body.next || '').startsWith('/') ? String(req.body.next) : '/settings';
    res.redirect(303, target);
  });

  // The quick switch in the header: flip the language and stay on the same page.
  r.post('/settings/locale', (req, res) => {
    const locale = normalizeLocale(oneOf(req.body.locale, LOCALES, { field: 'language' }));
    q.run(db, 'UPDATE users SET locale = ? WHERE id = ?', locale, req.user.id);
    const target = String(req.body.next || '').startsWith('/') ? String(req.body.next) : '/';
    res.redirect(303, target);
  });

  return r;
}
