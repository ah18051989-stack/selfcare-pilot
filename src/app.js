import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { attachUser, csrfProtection, takeFlash, setSessionSecret, ROLE_LABEL, ROLE_HOME } from './lib/auth.js';
import { q } from './db/index.js';
import { unreadCount } from './lib/notify.js';

// كاش 20 ثانية لعدد الإشعارات غير المقروءة: رقم شارة، مش حركة فلوس، ومش لازم استعلام كل صفحة
const unreadCache = new Map();
function unreadFor(db, userId) {
  const hit = unreadCache.get(userId);
  if (hit && Date.now() - hit.at < 20000) return hit.n;
  const n = unreadCount(db, userId);
  unreadCache.set(userId, { n, at: Date.now() });
  return n;
}
import { buildNav } from './lib/nav.js';
import { can, MODULES, LEVEL_LABEL, permsOf, PRESETS } from './lib/perms.js';
import { makeT, makeMsg, localeOf, dirOf, normalizeLocale, LOCALE_LABEL, LOCALES, LOCALE_COOKIE, DEFAULT_GUEST_LOCALE } from './i18n/index.js';
import { localizedReason } from './lib/reasons.js';
import { fieldLabel } from './i18n/field-labels.js';
import { formatEGP, formatPct } from './lib/money.js';
import { formatDate, formatDateTime } from './lib/dates.js';
import { PROVIDER_TYPES, PRICE_SOURCE_LABEL } from './lib/pricing.js';
import { HttpError, jsonForScript, safeBack } from './lib/validate.js';
import { patchExpressAsync } from './lib/async-route.js';
import authRoutes from './routes/auth.js';
import memberRoutes from './routes/member.js';
import approvalsRoutes from './routes/approvals.js';
import claimsRoutes from './routes/claims.js';
import settlementRoutes from './routes/settlement.js';
import adminRoutes from './routes/admin.js';
import portalRoutes from './routes/portal.js';
import catalogRoutes from './routes/catalog.js';
import documentRoutes, { DOC_TYPES, DOC_STATUS } from './routes/documents.js';
import paymentRoutes from './routes/payments.js';
import reconciliationRoutes from './routes/reconciliations.js';
import programRoutes from './routes/programs.js';
import assistantRoutes from './routes/assistant.js';
import preAuthRoutes from './routes/preauth.js';
import visitRoutes from './routes/visits.js';
import pharmacyRoutes from './routes/pharmacy.js';
import performRoutes from './routes/perform.js';
import notificationRoutes from './routes/notifications.js';
import icd10Routes from './routes/icd10.js';
import pwaRoutes from './routes/pwa.js';
import policyRoutes from './routes/policy.js';
import settingsRoutes from './routes/settings.js';

// Database errors that mean "not ready yet" rather than "broken".
function isDatabaseWaking(err) {
  const code = String(err && (err.code || '') );
  const message = String((err && err.message) || '').toLowerCase();
  return ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', '57P03', '08006', '08001', '08003', '53300'].includes(code)
    || message.includes('connection terminated')
    || message.includes('timeout exceeded when trying to connect')
    || message.includes('the database system is starting up')
    || message.includes('too many clients')
    || message.includes('اتصال بقاعدة البيانات اتقفل');
}

const here = path.dirname(fileURLToPath(import.meta.url));

const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));

const TONE = {
  pending: 'warn', documents_requested: 'warn', approved: 'ok', rejected: 'bad',
  received: 'info', calculated: 'info', partially_paid: 'warn', paid: 'ok',
};


// صفحة الخطأ بترندر لوحدها؛ لو حتى هي فشلت، بنرجّع HTML بسيط — أي طلب وحش مايوقّعش المنصة
function sendErrorPage(res, code, payload) {
  const plain = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${code}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{font-family:system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f3f5f9;color:#1b2a41}
    .box{background:#fff;border-radius:14px;padding:2rem 2.4rem;box-shadow:0 8px 30px rgba(16,32,64,.12);text-align:center;max-width:32rem}
    h1{margin:.2rem 0 .6rem;font-size:1.4rem}p{color:#54637a}</style></head>
    <body><div class="box"><div style="font-size:2rem;font-weight:700;color:#1A4FC4">${code}</div>
    <h1>${payload.title || 'Error'}</h1><p>${payload.message || ''}</p></div></body></html>`;
  try {
    res.status(code).render('error', payload, (renderErr, html) => {
      if (renderErr) {
        console.error('[error page failed]', renderErr);
        res.status(code).type('html').send(plain);
        return;
      }
      res.send(html);
    });
  } catch (renderErr) {
    console.error('[error page failed]', renderErr);
    res.status(code).type('html').send(plain);
  }
}

export function createApp({ db, config }) {
  // A rejected promise from an async handler must reach the error page, not kill the process.
  patchExpressAsync();
  setSessionSecret(config.sessionSecret);
  const app = express();
  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  // كاش القوالب: من غير كده EJS بيعيد ترجمة كل قالب في كل طلب
  app.set('view cache', true);
  app.set('views', path.join(here, 'views'));
  app.set('trust proxy', 1);

  app.locals.assetVersion = String(process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '').slice(0, 8) || 'dev';
  // صفحة أي خطأ لازم ترندر حتى لو الطلب وقع قبل ما الـlocals تتظبط (body parser، static، إلخ)
  app.use((req, res, next) => {
    const rawLang = String(req.headers.cookie || '').split(';').map((c) => c.trim())
      .find((c) => c.startsWith(LOCALE_COOKIE + '='));
    const cookieLang = rawLang ? decodeURIComponent(rawLang.slice(LOCALE_COOKIE.length + 1)) : '';
    const fallbackLocale = normalizeLocale(cookieLang || DEFAULT_GUEST_LOCALE);
    res.locals.locale = fallbackLocale;
    res.locals.dir = dirOf(fallbackLocale);
    res.locals.t = makeT(fallbackLocale);
    res.locals.msg = makeMsg(fallbackLocale);
    res.locals.user = null;
    res.locals.csrf = '';
    // اسم الخدمة بلغة الواجهة: عربي لو متاح، وإلا الاسم الإنجليزي
    res.locals.serviceName = (row) => {
      if (!row) return '';
      const arabic = res.locals.locale === 'ar' ? (row.service_name_ar || row.name_ar) : null;
      return arabic || row.service_name || row.name || '';
    };
    res.locals.unread = 0;
    res.locals.currentPath = req.originalUrl || '/';
    res.locals.ROLE_HOME = ROLE_HOME;
    res.locals.roleLabel = (role) => ROLE_LABEL[role] || role;
    res.locals.LOCALE_LABEL = LOCALE_LABEL;
    res.locals.LOCALES = LOCALES;
    res.locals.formatEGP = formatEGP;
    res.locals.formatPct = formatPct;
    res.locals.pageTitle = (raw) => {
      const text = String(raw == null ? '' : raw);
      const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
      const translated = makeT(fallbackLocale)(`page.${slug}`);
      return translated === `page.${slug}` ? text : translated;
    };
    next();
  });
  // زمن السيرفر لكل طلب في هيدر Server-Timing — بيفرّق بين بطء الشبكة وبطء الكود
  app.use((req, res, next) => {
    const t0 = process.hrtime.bigint();
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (statusCode, headers) => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      res.setHeader('Server-Timing', `app;dur=${ms.toFixed(1)}`);
      return writeHead(statusCode, headers);
    };
    next();
  });
  app.use(express.urlencoded({ extended: false, limit: '200kb' }));
  app.use('/static', express.static(path.join(here, '..', 'public'), { maxAge: '1h' }));
  // ===== Digital Asset Links لتطبيق الأندرويد (TWA) =====
  // البصمة بتتقرأ من البيئة لو موجودة، وإلا البصمة المسجلة بتاعة keystore الإصدار.
  app.get('/.well-known/assetlinks.json', (req, res) => {
    const fromEnv = String(process.env.ANDROID_APP_FINGERPRINTS || '')
      .split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
    const fingerprints = fromEnv.length ? fromEnv : [
      'EB:F1:75:55:B9:D1:CE:B1:9F:7A:F2:3D:00:72:65:B7:F7:ED:9C:13:BB:7E:80:D0:6B:A9:FC:A3:9B:34:FD:1A',
    ];
    res.type('application/json').send(JSON.stringify([{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.elaraby.healthcare',
        sha256_cert_fingerprints: fingerprints,
      },
    }], null, 2));
  });

  app.use('/', pwaRoutes());

  // صفحة "صحّي المنصة" بتستضاف برّه المنصة، فمحتاجة تقرأ حالة /healthz من دومين تاني.
  // CORS على /healthz بس — باقي المنصة زي ما هي.
  app.get('/healthz', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
    ok: true,
    app: 'selfcare-pilot',
    version: pkg.version,
    modules: ['auth', 'member', 'approvals', 'claims', 'network', 'pricing', 'portal', 'catalog', 'documents', 'payments', 'preauth', 'visits', 'pharmacy', 'assistant', 'admin'],
    time: new Date().toISOString(),
    startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
      db: db.driver === 'pg' ? 'postgres' : 'sqlite',
    });
  });
  // جهوزية حقيقية: /healthz بيقول إن العملية شغالة، لكن /readyz بيتأكد إن الداتابيز بترد.
  // صفحة "صحّي المنصة" بتسأل /readyz عشان ماتحوّلش المستخدم قبل ما التطبيق يقدر يخدم.
  app.get('/readyz', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    try {
      q.get(db, 'SELECT 1 AS ok');
      res.json({ ok: true, db: 'ready', version: pkg.version, time: new Date().toISOString() });
    } catch (err) {
      res.status(503).json({ ok: false, db: 'waking', retrySeconds: 6, time: new Date().toISOString() });
    }
  });
  app.options('/readyz', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.status(204).end();
  });

  app.options('/healthz', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.status(204).end();
  });

  app.use(attachUser(db, config));
  app.use((req, res, next) => {
    takeFlash(db, req, res);
    res.locals.ROLE_LABEL = ROLE_LABEL;
    res.locals.ROLE_HOME = ROLE_HOME;
    res.locals.can = (moduleKey, action = 'view') => (req.user ? can(req.user, moduleKey, action) : false);
    res.locals.PERM_MODULES = MODULES;
    res.locals.PERM_LEVEL_LABEL = LEVEL_LABEL;
    res.locals.myPerms = req.user ? permsOf(req.user) : {};
    // Code links appear only when the account can open the target page
    res.locals.claimHref = (cid) => (req.user && can(req.user, 'claims', 'view') ? `/claims/${cid}` : null);
    res.locals.authHref = (aid) => (req.user && can(req.user, 'preauth', 'view') && req.user.role !== 'provider'
      ? `/preauth/${aid}` : null);
    res.locals.approvalHref = (rid) => (req.user && can(req.user, 'requests', 'view') ? `/approvals/${rid}` : null);
    res.locals.PERM_PRESETS = PRESETS;
    res.locals.PROVIDER_TYPES = PROVIDER_TYPES;
    res.locals.DOC_TYPES = DOC_TYPES;
    res.locals.DOC_STATUS = DOC_STATUS;
    res.locals.formatEGP = formatEGP;
    res.locals.jsonForScript = jsonForScript;
    res.locals.safeBack = safeBack;
    res.locals.formatPct = formatPct;
    // صافي المطالبة قبل الرسوم الإدارية والضرايب: الرسوم بتظهر في شاشة السداد بس
    res.locals.netBeforeFees = (claim) => Number((claim && claim.net_payable_piasters) || 0)
      + Number((claim && claim.admin_fee_piasters) || 0);
    res.locals.formatDate = formatDate;
    res.locals.formatDateTime = formatDateTime;
    res.locals.unread = req.user ? unreadFor(db, req.user.id) : 0;
    // ===== Interface language for this request =====
    // A signed-in account owns its language; a visitor picks it with the cookie from the login page.
    const rawLang = String(req.headers.cookie || '').split(';').map((c) => c.trim())
      .find((c) => c.startsWith(LOCALE_COOKIE + '='));
    const cookieLang = rawLang ? decodeURIComponent(rawLang.slice(LOCALE_COOKIE.length + 1)) : '';
    const locale = req.user
      ? normalizeLocale(localeOf(req.user))
      : normalizeLocale(cookieLang || DEFAULT_GUEST_LOCALE);
    req.locale = locale;
    const t = makeT(locale);
    // سبب القرار بيتعرض بلغة الواجهة (السجل الإنجليزي بيفضل زي ما هو في قاعدة البيانات)
    res.locals.reasonText = (row) => localizedReason(t, row);
    res.locals.locale = locale;
    res.locals.dir = dirOf(locale);
    res.locals.t = t;
    res.locals.msg = makeMsg(locale);
    res.locals.currentPath = req.originalUrl || '/';
    res.locals.LOCALE_LABEL = LOCALE_LABEL;
    res.locals.LOCALES = LOCALES;
    res.locals.authStateText = (state) => {
      const key = `auth_state.${state}`;
      const label = t(key);
      return label === key ? String(state || '') : label;
    };
    res.locals.pageTitle = (raw) => {
      const text = String(raw == null ? '' : raw);
      const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
      if (!slug) return text;
      const key = `title.${slug}`;
      const label = t(key);
      return label === key ? text : label;
    };
    res.locals.statusLabel = (status) => {
      const key = `status.${status}`;
      const label = t(key);
      return label === key ? status : label;
    };
    res.locals.methodLabel = (method) => {
      const key = `method.${method}`;
      const label = t(key);
      return label === key ? method : label;
    };
    res.locals.categoryLabel = (category) => {
      const key = `category.${String(category || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
      const label = t(key);
      return label === key ? category : label;
    };
    res.locals.priceSourceLabel = (source) => {
      const key = `price_source.${source}`;
      const label = t(key);
      return label === key ? (PRICE_SOURCE_LABEL[source] || source) : label;
    };
    res.locals.providerTypeLabel = (type) => {
      const key = `provider_type.${type}`;
      const label = t(key);
      return label === key ? (PROVIDER_TYPES[type] || type) : label;
    };
    res.locals.roleLabel = (role) => {
      const key = `role.${role}`;
      const label = t(key);
      return label === key ? (ROLE_LABEL[role] || role) : label;
    };
    res.locals.nav = req.user ? buildNav(db, req.user, req.path, res.locals.unread) : [];
    res.locals.appVersion = pkg.version;
    res.locals.title = 'Elaraby Healthcare';
    res.locals.showDemoHint = config.nodeEnv !== 'production';
    res.locals.tone = (status) => TONE[status] || 'info';
    next();
  });
  app.use(csrfProtection);

  app.use(authRoutes(db, config));
  app.use('/member', memberRoutes(db, config));
  app.use('/approvals', approvalsRoutes(db, config));
  app.use('/claims', claimsRoutes(db, config));
  app.use('/settlement', settlementRoutes(db, config));
  app.use('/portal', portalRoutes(db, config));
  app.use('/catalog', catalogRoutes(db, config));
  app.use('/documents', documentRoutes(db, config));
  app.use('/payments', paymentRoutes(db, config));
  app.use('/reconciliations', reconciliationRoutes(db, config));
  app.use('/programs', programRoutes(db, config));
  app.use('/assistant', assistantRoutes(db, config));
  app.use('/preauth', preAuthRoutes(db, config));
  app.use('/', visitRoutes(db, config));
  app.use('/', pharmacyRoutes(db, config));
  app.use('/', performRoutes(db, config));
  app.use('/admin', adminRoutes(db, config));
  app.use('/notifications', notificationRoutes(db, config));
  app.use('/', policyRoutes(db, config));
  app.use('/', settingsRoutes(db, config));
  app.use('/', icd10Routes(db, config));

  app.use((req, res) => {
    res.status(404).render('error', { title: 'Not found', code: 404, message: 'The page you are looking for does not exist..' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    // Any error that carries a 4xx status is a validation/authorisation problem: show it, do not crash.
    const status = Number(err && err.status);
    if (err instanceof HttpError || (status >= 400 && status < 500)) {
      const code = err instanceof HttpError ? err.status : status;
      const msgOf = typeof res.locals.msg === 'function' ? res.locals.msg : (x) => x;
      return sendErrorPage(res, code, {
        title: code === 404 ? 'Not found' : 'Error',
        code,
        message: msgOf(err.message, err.params && err.params.field !== undefined
          ? { ...err.params, field: fieldLabel(res.locals.locale, err.params.field) }
          : err.params),
      });
    }
    console.error('[unhandled]', err);
    // A sleeping database (free-tier Postgres pauses when idle) is not a crash: tell the person
    // what is happening and let the page retry itself instead of showing a white 500.
    if (isDatabaseWaking(err)) {
      return sendErrorPage(res, 503, {
        title: 'Starting up', code: 503,
        message: 'The service is waking up its database. This page retries itself in a few seconds.',
        retrySeconds: 6,
      });
    }
    return sendErrorPage(res, 500, { title: 'Server error', code: 500, message: 'Something went wrong. Try again in a moment.' });
  });

  return app;
}
