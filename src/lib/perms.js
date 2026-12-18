// ===== Platform modules and permissions =====
// Every module has 3 levels: view, create, edit (edit includes the previous level)
export const MODULES = [
  { key: 'network', label: 'Network Providers', home: '/admin/providers' },
  { key: 'prices', label: 'Price Lists', home: '/admin/prices' },
  { key: 'catalog', label: 'Services & Drugs Catalog', home: '/catalog' },
  { key: 'requests', label: 'Approval Requests', home: '/approvals' },
  { key: 'preauth', label: 'Pre-Approvals', home: '/preauth' },
  { key: 'visits', label: 'Encounters', home: '/visits' },
  { key: 'claims', label: 'Claims', home: '/claims' },
  { key: 'payments', label: 'Payments', home: '/payments' },
  { key: 'documents', label: 'Documents', home: '/documents' },
  { key: 'users', label: 'Users & Permissions', home: '/admin/users' },
  { key: 'reports', label: 'Reports & Dashboard', home: '/admin' },
  { key: 'policies', label: 'Companies & Policies', home: '/admin/policies' },
  { key: 'pharmacy', label: 'Pharmacies & Dispensing', home: '/dispense' },
];

export const LEVELS = { none: 0, view: 1, create: 2, edit: 3 };
export const LEVEL_LABEL = {
  none: 'No access',
  view: 'View only',
  create: 'View & create',
  edit: 'View, create & edit',
};

export const ALL_PERMS = Object.fromEntries(MODULES.map((m) => [m.key, 'edit']));

// Default permissions per role (when the account has no custom permissions)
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

// Presets offered on the users screen
export const PRESETS = [
  {
    key: 'network_staff',
    label: 'Network officer',
    role: 'approvals',
    perms: { network: 'edit', prices: 'edit', catalog: 'edit' },
  },
  {
    key: 'preauth_doctor',
    label: 'Pre-approvals doctor',
    role: 'approvals',
    perms: { preauth: 'edit' },
  },
  {
    key: 'approvals_reception',
    label: 'Approvals desk',
    role: 'approvals',
    perms: { requests: 'view' },
  },
  {
    key: 'pharmacist',
    label: 'Pharmacist (dispense only)',
    role: 'provider',
    perms: { pharmacy: 'create' },
  },
  {
    key: 'claims_officer',
    label: 'Claims & payments officer',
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

// Effective permissions: admin always everything; others get custom or role defaults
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
        title: 'Not allowed', code: 403, message: 'This page is not within your account permissions..',
      });
    }
    return next();
  };
}

// Home page per role and the module that controls it
const ROLE_HOME_MODULE = {
  admin: ['/admin', 'reports'],
  approvals: ['/approvals', 'requests'],
  claims: ['/claims', 'claims'],
  member: ['/member', 'requests'],
  provider: ['/portal', null],
};

// First page the account is allowed (after sign-in or when the original page is not allowed)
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
