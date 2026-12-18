import { q } from '../db/index.js';
import { unreadCount } from './notify.js';
import { can } from './perms.js';

const countOf = (db, sql, ...params) => Number(q.get(db, sql, ...params)?.c || 0);

// Sidebar items by account permission
export function buildNav(db, user, currentPath = '') {
  if (!user) return [];
  const unread = unreadCount(db, user.id);
  const bell = { label: 'Notifications', href: '/notifications', icon: 'bell', badge: unread || null };
  const assistant = { label: 'Assistant', href: '/assistant', icon: 'spark' };
  const groups = [];

  if (user.role === 'member') {
    groups.push({
      title: 'Member Portal',
      items: [
        { label: 'My Requests', href: '/member', icon: 'home', exact: true },
        { label: 'My Pre-Approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'All My Requests', href: '/member/requests', icon: 'clipboard', sub: true },
        { label: 'New Approval Request', href: '/member/requests/new', icon: 'plus' },
        { label: 'My Encounters', href: '/visits', icon: 'clipboard' },
        { label: 'My Claims', href: '/member/claims', icon: 'wallet' },
        { label: 'My Dispenses', href: '/member/dispenses', icon: 'pill' },
        { label: 'Drug Catalog', href: '/drugs', icon: 'list' },
        { label: 'Documents', href: '/documents', icon: 'doc' },
        { label: 'Service Catalog', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'approvals') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'Approvals',
      items: [
        { label: 'Approvals', href: '/approvals', icon: 'clipboard', exact: true, badge: open || null },
        { label: 'Pre-Approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'Encounters', href: '/visits', icon: 'clipboard' },
        { label: 'Documents', href: '/documents', icon: 'doc' },
        { label: 'Service Catalog', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'claims') {
    const pending = countOf(db, "SELECT COUNT(*) AS c FROM claims WHERE status IN ('received','calculated','partially_paid')");
    groups.push({
      title: 'Claims',
      items: [
        { label: 'Claims', href: '/claims', icon: 'wallet', exact: true, badge: pending || null },
        { label: 'Encounters', href: '/visits', icon: 'clipboard' },
        { label: 'Dispensing', href: '/dispense', icon: 'pill' },
        { label: 'Drug Catalog', href: '/drugs', icon: 'list' },
        { label: 'Payments', href: '/payments', icon: 'cash' },
        { label: 'Documents', href: '/documents', icon: 'doc' },
        { label: 'Service Catalog', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'provider') {
    const providerRow = q.get(db, 'SELECT type FROM providers WHERE id = ?', user.provider_id);
    if (providerRow && providerRow.type === 'pharmacy') {
      const pendingRx = countOf(db, 'SELECT COUNT(*) AS c FROM dispenses WHERE pharmacy_id = ?', user.provider_id);
      groups.push({
        title: 'Pharmacy Portal',
        items: [
          { label: 'Overview', href: '/portal', icon: 'home', exact: true },
          { label: 'Dispenses', href: '/dispense', icon: 'pill', badge: pendingRx || null },
          { label: 'New Dispense', href: '/dispense/new', icon: 'plus' },
          { label: 'Drug Catalog', href: '/drugs', icon: 'list' },
          { label: 'Claims', href: '/portal/claims', icon: 'wallet' },
          { label: 'Payments', href: '/portal/payments', icon: 'cash' },
          { label: 'Documents', href: '/documents', icon: 'doc' },
        ],
      });
      groups.push({ title: 'Account', items: [assistant, bell] });
      return groups;
    }
    const scope = [Number(user.provider_id)];
    const kids = q.all(db, 'SELECT id FROM providers WHERE parent_id = ?', user.provider_id).map((r) => Number(r.id));
    const ids = scope.concat(kids);
    const marks = ids.map(() => '?').join(',');
    const open = countOf(db, `SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested') AND provider_id IN (${marks})`, ...ids);
    const claimsOpen = countOf(db, `SELECT COUNT(*) AS c FROM claims WHERE status IN ('received','calculated','partially_paid') AND provider_id IN (${marks})`, ...ids);
    groups.push({
      title: 'Provider Portal',
      items: [
        { label: 'Overview', href: '/portal', icon: 'home', exact: true },
        { label: 'Approval Requests', href: '/portal/requests', icon: 'clipboard', badge: open || null },
        { label: 'Pre-Approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'New Approval Request', href: '/portal/requests/new', icon: 'plus' },
        { label: 'Encounters', href: '/visits', icon: 'clipboard' },
        { label: 'New Encounter', href: '/visits/new', icon: 'plus' },
        { label: 'Claim Batch', href: '/batches', icon: 'upload' },
        { label: 'Claims', href: '/portal/claims', icon: 'wallet', badge: claimsOpen || null },
        { label: 'Price List', href: '/portal/prices', icon: 'tag' },
        { label: 'Payments', href: '/portal/payments', icon: 'cash' },
        { label: 'Documents', href: '/documents', icon: 'doc' },
      ],
    });
  } else if (user.role === 'policy_owner') {
    groups.push({
      title: 'My policy',
      items: [
        { label: 'Policy Overview', href: '/policy', icon: 'home', exact: true },
        { label: 'Exceptions', href: '/policy/exceptions', icon: 'shield' },
        { label: 'Notifications', href: '/notifications', icon: 'bell' },
      ],
    });
  } else if (user.role === 'admin') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'Administration',
      items: [
        { label: 'Overview', href: '/admin', icon: 'home', exact: true, badge: open || null },
        { label: 'Approvals', href: '/approvals', icon: 'clipboard' },
        { label: 'Pre-Approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'Encounters', href: '/visits', icon: 'clipboard' },
        { label: 'Dispensing', href: '/dispense', icon: 'pill' },
        { label: 'Drug Catalog', href: '/drugs', icon: 'list' },
        { label: 'Users & Permissions', href: '/admin/users', icon: 'users' },
        { label: 'Companies & Policies', href: '/admin/policies', icon: 'shield' },
        { label: 'Documents', href: '/documents', icon: 'doc' },
        { label: 'Diagnosis Report', href: '/reports/diagnoses', icon: 'chart' },
        { label: 'ICD-10 Codes', href: '/admin/icd10', icon: 'list', sub: true },
        { label: 'Diagnosis Report', href: '/reports/diagnoses', icon: 'chart' },
        { label: 'ICD-10 Codes', href: '/admin/icd10', icon: 'list', sub: true },
        { label: 'Audit Log', href: '/admin/audit', icon: 'chart' },
        { label: 'Assistant Transcripts', href: '/admin/assistant-log', icon: 'spark' },
      ],
    });
    groups.push({
      title: 'Network & Pricing',
      items: [
        { label: 'Network Providers', href: '/admin/providers', icon: 'building' },
        { label: 'Price Lists', href: '/admin/prices', icon: 'tag' },
        { label: 'Service Catalog', href: '/admin/services', icon: 'list' },
        { label: 'Payments', href: '/payments', icon: 'cash' },
      ],
    });
  }

  // Admin and network group for any account with permission (not for members/or regular providers)
  if (!['member', 'provider'].includes(user.role)) {
    groups.push({
      title: 'Administration & Network',
      items: [
        { label: 'Overview', href: '/admin', icon: 'home', exact: true },
        { label: 'Network Providers', href: '/admin/providers', icon: 'building' },
        { label: 'Price Lists', href: '/admin/prices', icon: 'tag' },
        { label: 'Service Catalog', href: '/admin/services', icon: 'list' },
        { label: 'Users & Permissions', href: '/admin/users', icon: 'users' },
        { label: 'Audit Log', href: '/admin/audit', icon: 'chart' },
        { label: 'Assistant Transcripts', href: '/admin/assistant-log', icon: 'spark' },
      ],
    });
  }

  // Each item carries its module and required permission; disallowed items are dropped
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

  if (groups.length) groups.push({ title: 'My Account', items: [assistant, bell] });

  const isActive = (item) => {
    if (!currentPath) return false;
    if (item.exact) return currentPath === item.href;
    return currentPath === item.href || currentPath.startsWith(item.href + '/');
  };
  for (const g of kept) for (const it of g.items) it.active = isActive(it);
  return kept;
}
