import { q } from '../db/index.js';
import { unreadCount } from './notify.js';
import { can } from './perms.js';

const countOf = (db, sql, ...params) => Number(q.get(db, sql, ...params)?.c || 0);

// بنود القائمة الجانبية حسب صلاحية الحساب
export function buildNav(db, user, currentPath = '') {
  if (!user) return [];
  const unread = unreadCount(db, user.id);
  const bell = { label: 'الإشعارات', href: '/notifications', icon: 'bell', badge: unread || null };
  const assistant = { label: 'مساعدك', href: '/assistant', icon: 'spark' };
  const groups = [];

  if (user.role === 'member') {
    groups.push({
      title: 'بوابة المشترك',
      items: [
        { label: 'طلباتي', href: '/member', icon: 'home', exact: true },
        { label: 'موافقاتي المسبقة', href: '/preauth', icon: 'shield', sub: true },
        { label: 'كل طلباتي', href: '/member/requests', icon: 'clipboard', sub: true },
        { label: 'طلب موافقة جديد', href: '/member/requests/new', icon: 'plus' },
        { label: 'كشوفي', href: '/visits', icon: 'clipboard' },
        { label: 'مطالباتي', href: '/member/claims', icon: 'wallet' },
        { label: 'صرفاتي', href: '/member/dispenses', icon: 'pill' },
        { label: 'كتالوج الأدوية', href: '/drugs', icon: 'list' },
        { label: 'الوثائق', href: '/documents', icon: 'doc' },
        { label: 'كتالوج الخدمات', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'approvals') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'قسم الموافقات',
      items: [
        { label: 'الموافقات', href: '/approvals', icon: 'clipboard', exact: true, badge: open || null },
        { label: 'الموافقات المسبقة', href: '/preauth', icon: 'shield', sub: true },
        { label: 'الكشوف الإلكترونية', href: '/visits', icon: 'clipboard' },
        { label: 'الوثائق', href: '/documents', icon: 'doc' },
        { label: 'كتالوج الخدمات', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'claims') {
    const pending = countOf(db, "SELECT COUNT(*) AS c FROM claims WHERE status IN ('received','calculated','partially_paid')");
    groups.push({
      title: 'قسم الكليمز',
      items: [
        { label: 'الكليمز', href: '/claims', icon: 'wallet', exact: true, badge: pending || null },
        { label: 'الكشوف الإلكترونية', href: '/visits', icon: 'clipboard' },
        { label: 'صرف الأدوية', href: '/dispense', icon: 'pill' },
        { label: 'كتالوج الأدوية', href: '/drugs', icon: 'list' },
        { label: 'الدفع', href: '/payments', icon: 'cash' },
        { label: 'الوثائق', href: '/documents', icon: 'doc' },
        { label: 'كتالوج الخدمات', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'provider') {
    const providerRow = q.get(db, 'SELECT type FROM providers WHERE id = ?', user.provider_id);
    if (providerRow && providerRow.type === 'pharmacy') {
      const pendingRx = countOf(db, 'SELECT COUNT(*) AS c FROM dispenses WHERE pharmacy_id = ?', user.provider_id);
      groups.push({
        title: 'بوابة الصيدلية',
        items: [
          { label: 'نظرة عامة', href: '/portal', icon: 'home', exact: true },
          { label: 'الصرف', href: '/dispense', icon: 'pill', badge: pendingRx || null },
          { label: 'صرف جديد', href: '/dispense/new', icon: 'plus' },
          { label: 'كتالوج الأدوية', href: '/drugs', icon: 'list' },
          { label: 'المطالبات', href: '/portal/claims', icon: 'wallet' },
          { label: 'الدفعات', href: '/portal/payments', icon: 'cash' },
          { label: 'الوثائق', href: '/documents', icon: 'doc' },
        ],
      });
      groups.push({ title: 'الحساب', items: [assistant, bell] });
      return groups;
    }
    const scope = [Number(user.provider_id)];
    const kids = q.all(db, 'SELECT id FROM providers WHERE parent_id = ?', user.provider_id).map((r) => Number(r.id));
    const ids = scope.concat(kids);
    const marks = ids.map(() => '?').join(',');
    const open = countOf(db, `SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested') AND provider_id IN (${marks})`, ...ids);
    const claimsOpen = countOf(db, `SELECT COUNT(*) AS c FROM claims WHERE status IN ('received','calculated','partially_paid') AND provider_id IN (${marks})`, ...ids);
    groups.push({
      title: 'بوابة مقدم الخدمة',
      items: [
        { label: 'نظرة عامة', href: '/portal', icon: 'home', exact: true },
        { label: 'طلبات الموافقة', href: '/portal/requests', icon: 'clipboard', badge: open || null },
        { label: 'الموافقات المسبقة', href: '/preauth', icon: 'shield', sub: true },
        { label: 'طلب موافقة جديد', href: '/portal/requests/new', icon: 'plus' },
        { label: 'الكشوف الإلكترونية', href: '/visits', icon: 'clipboard' },
        { label: 'كشف إلكتروني جديد', href: '/visits/new', icon: 'plus' },
        { label: 'باتش المطالبات', href: '/batches', icon: 'upload' },
        { label: 'المطالبات', href: '/portal/claims', icon: 'wallet', badge: claimsOpen || null },
        { label: 'قائمة الأسعار', href: '/portal/prices', icon: 'tag' },
        { label: 'الدفعات', href: '/portal/payments', icon: 'cash' },
        { label: 'الوثائق', href: '/documents', icon: 'doc' },
      ],
    });
  } else if (user.role === 'admin') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'الإدارة',
      items: [
        { label: 'نظرة عامة', href: '/admin', icon: 'home', exact: true, badge: open || null },
        { label: 'الموافقات', href: '/approvals', icon: 'clipboard' },
        { label: 'الموافقات المسبقة', href: '/preauth', icon: 'shield', sub: true },
        { label: 'الكشوف الإلكترونية', href: '/visits', icon: 'clipboard' },
        { label: 'صرف الأدوية', href: '/dispense', icon: 'pill' },
        { label: 'كتالوج الأدوية', href: '/drugs', icon: 'list' },
        { label: 'المستخدمون والصلاحيات', href: '/admin/users', icon: 'users' },
        { label: 'الوثائق', href: '/documents', icon: 'doc' },
        { label: 'سجل الحركات', href: '/admin/audit', icon: 'chart' },
        { label: 'سجل محادثات المساعدين', href: '/admin/assistant-log', icon: 'spark' },
      ],
    });
    groups.push({
      title: 'الشبكة والتسعير',
      items: [
        { label: 'الشبكة الطبية', href: '/admin/providers', icon: 'building' },
        { label: 'قوائم الأسعار', href: '/admin/prices', icon: 'tag' },
        { label: 'كتالوج الخدمات', href: '/admin/services', icon: 'list' },
        { label: 'الدفع', href: '/payments', icon: 'cash' },
      ],
    });
  }

  // مجموعة الإدارة والشبكة لأي حساب عنده صلاحية عليها (مش للمشترك/مقدم الخدمة العاديين)
  if (!['member', 'provider'].includes(user.role)) {
    groups.push({
      title: 'الإدارة والشبكة',
      items: [
        { label: 'نظرة عامة', href: '/admin', icon: 'home', exact: true },
        { label: 'الشبكة الطبية', href: '/admin/providers', icon: 'building' },
        { label: 'قوائم الأسعار', href: '/admin/prices', icon: 'tag' },
        { label: 'كتالوج الخدمات', href: '/admin/services', icon: 'list' },
        { label: 'المستخدمون والصلاحيات', href: '/admin/users', icon: 'users' },
        { label: 'سجل الحركات', href: '/admin/audit', icon: 'chart' },
        { label: 'سجل محادثات المساعدين', href: '/admin/assistant-log', icon: 'spark' },
      ],
    });
  }

  // كل بند واخد الوحدة والصلاحية المطلوبة، وأي بند مش مسموح بيتشال
  const HREF_PERM = {
    '/member': ['requests', 'view'],
    '/member/requests/new': ['requests', 'create'],
    '/member/claims': ['claims', 'view'],
    '/member/dispenses': ['pharmacy', 'view'],
    '/preauth': ['preauth', 'view'],
    '/visits': ['visits', 'view'],
    '/visits/new': ['visits', 'create'],
    '/batches': ['visits', 'create'],
    '/dispense': ['pharmacy', 'view'],
    '/dispense/new': ['pharmacy', 'create'],
    '/drugs': ['catalog', 'view'],
    '/documents': ['documents', 'view'],
    '/catalog': ['catalog', 'view'],
    '/approvals': ['requests', 'view'],
    '/claims': ['claims', 'view'],
    '/payments': ['payments', 'view'],
    '/portal': [null, 'view'],
    '/portal/requests': ['requests', 'view'],
    '/portal/requests/new': ['requests', 'create'],
    '/portal/claims': ['claims', 'view'],
    '/portal/prices': ['prices', 'view'],
    '/portal/payments': ['payments', 'view'],
    '/admin': ['reports', 'view'],
    '/admin/users': ['users', 'view'],
    '/admin/providers': ['network', 'view'],
    '/admin/prices': ['prices', 'view'],
    '/admin/services': ['catalog', 'view'],
    '/admin/audit': ['reports', 'view'],
    '/admin/assistant-log': ['reports', 'view'],
  };
  for (const g of groups) {
    g.items = g.items.filter((item) => {
      const rule = HREF_PERM[item.href];
      if (!rule || !rule[0]) return true;
      return can(user, rule[0], rule[1]);
    });
  }
  const seenHref = new Set();
  for (const g of groups) {
    g.items = g.items.filter((item) => {
      if (seenHref.has(item.href)) return false;
      seenHref.add(item.href);
      return true;
    });
  }
  const kept = groups.filter((g) => g.items.length);

  if (groups.length) groups.push({ title: 'حسابي', items: [assistant, bell] });

  const isActive = (item) => {
    if (!currentPath) return false;
    if (item.exact) return currentPath === item.href;
    return currentPath === item.href || currentPath.startsWith(item.href + '/');
  };
  for (const g of kept) for (const it of g.items) it.active = isActive(it);
  return kept;
}
