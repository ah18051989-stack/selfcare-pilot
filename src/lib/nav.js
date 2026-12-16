import { q } from '../db/index.js';
import { unreadCount } from './notify.js';

const countOf = (db, sql, ...params) => Number(q.get(db, sql, ...params)?.c || 0);

// بنود القائمة الجانبية حسب صلاحية الحساب
export function buildNav(db, user, currentPath = '') {
  if (!user) return [];
  const unread = unreadCount(db, user.id);
  const bell = { label: 'الإشعارات', href: '/notifications', icon: 'bell', badge: unread || null };
  const groups = [];

  if (user.role === 'member') {
    groups.push({
      title: 'بوابة المشترك',
      items: [
        { label: 'طلباتي', href: '/member', icon: 'home', exact: true },
        { label: 'طلب موافقة جديد', href: '/member/requests/new', icon: 'plus' },
        { label: 'مطالباتي', href: '/member/claims', icon: 'wallet' },
      ],
    });
  } else if (user.role === 'approvals') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'قسم الموافقات',
      items: [
        { label: 'طلبات الموافقة', href: '/approvals', icon: 'clipboard', exact: true, badge: open || null },
      ],
    });
  } else if (user.role === 'claims') {
    const pending = countOf(db, "SELECT COUNT(*) AS c FROM claims WHERE status IN ('received','calculated','partially_paid')");
    groups.push({
      title: 'قسم الكليمز',
      items: [
        { label: 'الكليمز', href: '/claims', icon: 'wallet', exact: true, badge: pending || null },
      ],
    });
  } else if (user.role === 'provider') {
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
        { label: 'المطالبات', href: '/portal/claims', icon: 'wallet', badge: claimsOpen || null },
        { label: 'قائمة الأسعار', href: '/portal/prices', icon: 'tag' },
      ],
    });
  } else if (user.role === 'admin') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'الإدارة',
      items: [
        { label: 'نظرة عامة', href: '/admin', icon: 'home', exact: true, badge: open || null },
        { label: 'المستخدمون والصلاحيات', href: '/admin/users', icon: 'users' },
        { label: 'سجل الحركات', href: '/admin/audit', icon: 'doc' },
      ],
    });
    groups.push({
      title: 'الشبكة والتسعير',
      items: [
        { label: 'الشبكة الطبية', href: '/admin/providers', icon: 'building' },
        { label: 'قوائم الأسعار', href: '/admin/prices', icon: 'tag' },
        { label: 'الخدمات', href: '/admin/services', icon: 'list' },
      ],
    });
  }

  if (groups.length) groups.push({ title: 'حسابي', items: [bell] });

  const isActive = (item) => {
    if (!currentPath) return false;
    if (item.exact) return currentPath === item.href;
    return currentPath === item.href || currentPath.startsWith(item.href + '/');
  };
  for (const g of groups) for (const it of g.items) it.active = isActive(it);
  return groups;
}
