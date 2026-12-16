import { HttpError } from './validate.js';

// ===== وحدات المنظومة وصلاحياتها =====
// كل وحدة ليها 3 مستويات: عرض، إنشاء، تعديل (التعديل بيشمل اللي قبله)
export const MODULES = [
  { key: 'network', label: 'الشبكة الطبية', home: '/admin/providers' },
  { key: 'prices', label: 'قوائم الأسعار', home: '/admin/prices' },
  { key: 'catalog', label: 'كتالوج الخدمات والأدوية', home: '/catalog' },
  { key: 'requests', label: 'طلبات الموافقة', home: '/approvals' },
  { key: 'preauth', label: 'الموافقات المسبقة', home: '/preauth' },
  { key: 'visits', label: 'الكشوف الإلكترونية', home: '/visits' },
  { key: 'claims', label: 'الكليمز', home: '/claims' },
  { key: 'payments', label: 'الدفع', home: '/payments' },
  { key: 'documents', label: 'الوثائق', home: '/documents' },
  { key: 'users', label: 'المستخدمون والصلاحيات', home: '/admin/users' },
  { key: 'reports', label: 'التقارير ولوحة المؤشرات', home: '/admin' },
  { key: 'pharmacy', label: 'الصيدليات والصرف', home: '/dispense' },
];

export const LEVELS = { none: 0, view: 1, create: 2, edit: 3 };
export const LEVEL_LABEL = {
  none: 'مفيش وصول',
  view: 'عرض بس',
  create: 'عرض وإنشاء',
  edit: 'عرض وإنشاء وتعديل',
};

export const ALL_PERMS = Object.fromEntries(MODULES.map((m) => [m.key, 'edit']));

// الصلاحيات الافتراضية لكل دور (لو الحساب مالوش صلاحيات مخصصة)
export const ROLE_DEFAULTS = {
  admin: ALL_PERMS,
  approvals: {
    requests: 'edit', preauth: 'edit', visits: 'view', documents: 'edit', catalog: 'view', reports: 'view',
  },
  claims: {
    claims: 'edit', payments: 'create', visits: 'view', documents: 'edit', catalog: 'view', pharmacy: 'view',
  },
  member: {
    requests: 'create', preauth: 'view', visits: 'view', claims: 'view', documents: 'create', catalog: 'view', pharmacy: 'view',
  },
  provider: {
    requests: 'create', preauth: 'view', visits: 'edit', documents: 'create', catalog: 'view',
    prices: 'view', network: 'view', pharmacy: 'create',
  },
};

// قوالب جاهزة للعرض في شاشة المستخدمين
export const PRESETS = [
  {
    key: 'network_staff',
    label: 'موظف شبكة طبية',
    role: 'approvals',
    perms: { network: 'edit', prices: 'edit', catalog: 'edit' },
  },
  {
    key: 'preauth_doctor',
    label: 'دكتور موافقات مسبقة',
    role: 'approvals',
    perms: { preauth: 'edit' },
  },
  {
    key: 'approvals_reception',
    label: 'استقبال موافقات',
    role: 'approvals',
    perms: { requests: 'view' },
  },
  {
    key: 'pharmacist',
    label: 'صيدلي (صرف بس)',
    role: 'provider',
    perms: { pharmacy: 'create' },
  },
  {
    key: 'claims_officer',
    label: 'موظف كليمز ودفع',
    role: 'claims',
    perms: { claims: 'edit', payments: 'edit', documents: 'create', visits: 'view' },
  },
];

export const parsePerms = (raw) => {
  if (!raw) return null;
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const out = {};
    for (const m of MODULES) {
      const level = obj[m.key];
      if (level && LEVELS[level] !== undefined && level !== 'none') out[m.key] = level;
    }
    return Object.keys(out).length ? out : {};
  } catch { return null; }
};

// الصلاحيات الفعلية: admin دايمًا كل حاجة، وغيره المخصصة أو الافتراضية لدوره
export function permsOf(user) {
  if (!user) return {};
  if (user.role === 'admin') return { ...ALL_PERMS };
  const stored = parsePerms(user.permissions);
  if (stored !== null) return stored;
  return { ...(ROLE_DEFAULTS[user.role] || {}) };
}

export const levelOf = (user, moduleKey) => LEVELS[permsOf(user)[moduleKey] || 'none'] || 0;

export const can = (user, moduleKey, action = 'view') => levelOf(user, moduleKey) >= (LEVELS[action] || 1);

export function requirePerm(moduleKey, action = 'view') {
  return (req, res, next) => {
    if (!req.user) return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl || '/')}`);
    if (!can(req.user, moduleKey, action)) {
      return res.status(403).render('error', {
        title: 'غير مسموح', code: 403, message: 'الصفحة دي مش ضمن صلاحيات حسابك.',
      });
    }
    return next();
  };
}

// الصفحة الرئيسية لكل دور والوحدة اللي بتحكمها
const ROLE_HOME_MODULE = {
  admin: ['/admin', 'reports'],
  approvals: ['/approvals', 'requests'],
  claims: ['/claims', 'claims'],
  member: ['/member', 'requests'],
  provider: ['/portal', null],
};

// أول صفحة مسموح بيها الحساب (بعد الدخول أو لما الصفحة الأصلية مش مسموحة)
export function homeFor(user, fallback = '/') {
  if (!user) return '/login';
  const perms = permsOf(user);
  const home = ROLE_HOME_MODULE[user.role];
  if (home) {
    const [path, moduleKey] = home;
    if (!moduleKey || perms[moduleKey]) return path;
  }
  for (const m of MODULES) {
    if (perms[m.key]) return m.home;
  }
  return fallback;
}

export const permsSummary = (user) => {
  const perms = permsOf(user);
  return MODULES.filter((m) => perms[m.key]).map((m) => `${m.label}: ${LEVEL_LABEL[perms[m.key]]}`).join(' — ');
};
