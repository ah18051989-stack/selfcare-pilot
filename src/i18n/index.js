import en from './en.js';
import ar from './ar.js';

// ===== Interface translation =====
// English is the default and the fallback. Every visible string goes through t(key, params);
// data (service names, provider names, member names) is never translated.

export const LOCALES = ['en', 'ar'];
export const DEFAULT_LOCALE = 'en';
export const LOCALE_LABEL = { en: 'English', ar: 'العربية' };
export const LOCALE_DIR = { en: 'ltr', ar: 'rtl' };

const DICTS = { en, ar };

export function normalizeLocale(value) {
  const raw = String(value || '').toLowerCase();
  return LOCALES.includes(raw) ? raw : DEFAULT_LOCALE;
}

export const dirOf = (locale) => LOCALE_DIR[normalizeLocale(locale)] || 'ltr';

export function makeT(locale) {
  const lang = normalizeLocale(locale);
  const dict = DICTS[lang] || en;
  return function t(key, params) {
    let text = dict[key];
    if (text === undefined) text = en[key];
    if (text === undefined) return key; // a missing key shows itself, so it is easy to spot
    if (params) {
      text = text.replace(/\{(\w+)\}/g, (m, name) => (params[name] === undefined ? m : String(params[name])));
    }
    return text;
  };
}

export const t = (locale, key, params) => makeT(locale)(key, params);

export function localeOf(user) {
  return normalizeLocale(user && user.locale);
}

// ===== رسائل الـ routes (فلاش وأخطاء) =====
// المفاتيح مشتقة من النص الإنجليزي نفسه، فلو مفيش ترجمة بيرجع النص الإنجليزي زي ما هو
export const slugOfText = (text) => String(text || '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);

export const LOCALE_COOKIE = 'lang';
export const DEFAULT_GUEST_LOCALE = 'ar';
export const msgFor = (req) => makeMsg((req && req.locale) || localeOf(req && req.user));

export function makeMsg(locale) {
  const t = makeT(locale);
  return function msg(text, params) {
    const raw = String(text == null ? '' : text);
    const key = `msg.${slugOfText(raw)}`;
    let out = t(key);
    if (out === key) out = raw;
    if (params) out = out.replace(/\{(\w+)\}/g, (m, name) => (params[name] === undefined ? m : String(params[name])));
    return out;
  };
}
