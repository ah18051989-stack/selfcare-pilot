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
