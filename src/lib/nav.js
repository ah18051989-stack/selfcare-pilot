import { q } from '../db/index.js';
import { unreadCount } from './notify.js';
import { can } from './perms.js';

const countOf = (db, sql, ...params) => Number(q.get(db, sql, ...params)?.c || 0);

// Sidebar items by account permission
export function buildNav(db, user, currentPath = '') {
  if (!user) return [];
  const unread = unreadCount(db, user.id);
  const bell = { label: 'Notifications', key: 'nav.notifications', href: '/notifications', icon: 'bell', badge: unread || null };
  const assistant = { label: 'Assistant', key: 'nav.assistant', href: '/assistant', icon: 'spark' };
  const groups = [];

  if (user.role === 'member') {
    groups.push({
      title: 'Member Portal', key: 'nav_group.member_portal',
      items: [
        { label: 'My Requests', key: 'nav.my_requests', href: '/member', icon: 'home', exact: true },
        { label: 'My Pre-Approvals', key: 'nav.my_pre_approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'All My Requests', key: 'nav.all_my_requests', href: '/member/requests', icon: 'clipboard', sub: true },
        { label: 'New Approval Request', key: 'nav.new_approval_request', href: '/member/requests/new', icon: 'plus' },
        { label: 'My Encounters', key: 'nav.my_encounters', href: '/visits', icon: 'clipboard' },
        { label: 'My Dispenses', key: 'nav.my_dispenses', href: '/member/dispenses', icon: 'pill' },
        { label: 'Service Confirmation', key: 'nav.service_confirmation', href: '/member/services', icon: 'check' },
        { label: 'Drug Catalog', key: 'nav.drug_catalog', href: '/drugs', icon: 'list' },
        { label: 'Documents', key: 'nav.documents', href: '/documents', icon: 'doc' },
        { label: 'Service Catalog', key: 'nav.service_catalog', href: '/catalog', icon: 'list' },
        // حدود التغطية بتظهر بس لو صاحب الوثيقة منح المشترك الصلاحية
        ...(Number(user.show_coverage_limits) ? [{ label: 'Coverage Limits', key: 'nav.coverage_limits', href: '/member/limits', icon: 'shield' }] : []),
      ],
    });
  } else if (user.role === 'approvals') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'Approvals', key: 'nav_group.approvals',
      items: [
        { label: 'Approvals', key: 'nav.approvals', href: '/approvals', icon: 'clipboard', exact: true, badge: open || null },
        { label: 'Pre-Approvals', key: 'nav.pre_approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'Encounters', key: 'nav.encounters', href: '/visits', icon: 'clipboard' },
        { label: 'Documents', key: 'nav.documents', href: '/documents', icon: 'doc' },
        { label: 'Service Catalog', key: 'nav.service_catalog', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'claims') {
    const pending = countOf(db, "SELECT COUNT(*) AS c FROM claims WHERE status IN ('received','calculated','partially_paid')");
    groups.push({
      title: 'Claims', key: 'nav_group.claims',
      items: [
        { label: 'Claims', key: 'nav.claims', href: '/claims', icon: 'wallet', exact: true, badge: pending || null },
        { label: 'Encounters', key: 'nav.encounters', href: '/visits', icon: 'clipboard' },
        { label: 'Dispensing', key: 'nav.dispensing', href: '/dispense', icon: 'pill' },
        { label: 'Drug Catalog', key: 'nav.drug_catalog', href: '/drugs', icon: 'list' },
        { label: 'Settlement', key: 'nav.settlement', href: '/settlement', icon: 'cash' },
        { label: 'Payments', key: 'nav.payments', href: '/payments', icon: 'cash' },
        { label: 'Documents', key: 'nav.documents', href: '/documents', icon: 'doc' },
        { label: 'Service Catalog', key: 'nav.service_catalog', href: '/catalog', icon: 'list' },
      ],
    });
  } else if (user.role === 'provider') {
    const providerRow = q.get(db, 'SELECT type FROM providers WHERE id = ?', user.provider_id);
    if (providerRow && providerRow.type === 'pharmacy') {
      const pendingRx = countOf(db, 'SELECT COUNT(*) AS c FROM dispenses WHERE pharmacy_id = ?', user.provider_id);
      groups.push({
        title: 'Pharmacy Portal', key: 'nav_group.pharmacy_portal',
        items: [
          { label: 'Overview', key: 'nav.overview', href: '/portal', icon: 'home', exact: true },
          { label: 'Dispenses', key: 'nav.dispenses', href: '/dispense', icon: 'pill', badge: pendingRx || null },
          { label: 'New Dispense', key: 'nav.new_dispense', href: '/dispense/new', icon: 'plus' },
          { label: 'Drug Catalog', key: 'nav.drug_catalog', href: '/drugs', icon: 'list' },
          { label: 'Claims', key: 'nav.claims', href: '/portal/claims', icon: 'wallet' },
          { label: 'Payments', key: 'nav.payments', href: '/portal/payments', icon: 'cash' },
          { label: 'Documents', key: 'nav.documents', href: '/documents', icon: 'doc' },
        ],
      });
      groups.push({ title: 'Account', key: 'nav_group.account', items: [assistant, bell] });
      return groups;
    }
    const scope = [Number(user.provider_id)];
    const kids = q.all(db, 'SELECT id FROM providers WHERE parent_id = ?', user.provider_id).map((r) => Number(r.id));
    const ids = scope.concat(kids);
    const marks = ids.map(() => '?').join(',');
    const open = countOf(db, `SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested') AND provider_id IN (${marks})`, ...ids);
    const claimsOpen = countOf(db, `SELECT COUNT(*) AS c FROM claims WHERE status IN ('received','calculated','partially_paid') AND provider_id IN (${marks})`, ...ids);
    groups.push({
      title: 'Provider Portal', key: 'nav_group.provider_portal',
      items: [
        { label: 'Overview', key: 'nav.overview', href: '/portal', icon: 'home', exact: true },
        { label: 'Approval Requests', key: 'nav.approval_requests', href: '/portal/requests', icon: 'clipboard', badge: open || null },
        { label: 'Pre-Approvals', key: 'nav.pre_approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'New Approval Request', key: 'nav.new_approval_request', href: '/portal/requests/new', icon: 'plus' },
        { label: 'Encounters', key: 'nav.encounters', href: '/visits', icon: 'clipboard' },
        { label: 'New Encounter', key: 'nav.new_encounter', href: '/visits/new', icon: 'plus' },
        { label: 'Perform Services', key: 'nav.perform_services', href: '/perform', icon: 'check' },
        { label: 'Claim Batch', key: 'nav.claim_batch', href: '/batches', icon: 'upload' },
        { label: 'Monthly settlement', key: 'nav.settlement', href: '/settlement', icon: 'cash' },
        { label: 'Claims', key: 'nav.claims', href: '/portal/claims', icon: 'wallet', badge: claimsOpen || null },
        { label: 'Price List', key: 'nav.price_list', href: '/portal/prices', icon: 'tag' },
        { label: 'Payments', key: 'nav.payments', href: '/portal/payments', icon: 'cash' },
        { label: 'Documents', key: 'nav.documents', href: '/documents', icon: 'doc' },
      ],
    });
  } else if (user.role === 'policy_owner') {
    groups.push({
      title: 'My policy', key: 'nav_group.my_policy',
      items: [
        { label: 'Policy Overview', key: 'nav.policy_overview', href: '/policy', icon: 'home', exact: true },
        { label: 'Exceptions', key: 'nav.exceptions', href: '/policy/exceptions', icon: 'shield' },
        { label: 'Notifications', key: 'nav.notifications', href: '/notifications', icon: 'bell' },
      ],
    });
  } else if (user.role === 'admin') {
    const open = countOf(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending','documents_requested')");
    groups.push({
      title: 'Administration', key: 'nav_group.administration',
      items: [
        { label: 'Overview', key: 'nav.overview', href: '/admin', icon: 'home', exact: true, badge: open || null },
        { label: 'Approvals', key: 'nav.approvals', href: '/approvals', icon: 'clipboard' },
        { label: 'Pre-Approvals', key: 'nav.pre_approvals', href: '/preauth', icon: 'shield', sub: true },
        { label: 'Encounters', key: 'nav.encounters', href: '/visits', icon: 'clipboard' },
        { label: 'Dispensing', key: 'nav.dispensing', href: '/dispense', icon: 'pill' },
        { label: 'Perform Services', key: 'nav.perform_services', href: '/perform', icon: 'check' },
        { label: 'Drug Catalog', key: 'nav.drug_catalog', href: '/drugs', icon: 'list' },
        { label: 'Users & Permissions', key: 'nav.users_permissions', href: '/admin/users', icon: 'users' },
        { label: 'Companies & Policies', key: 'nav.companies_policies', href: '/admin/policies', icon: 'shield' },
        { label: 'Documents', key: 'nav.documents', href: '/documents', icon: 'doc' },
        { label: 'Claims', key: 'nav.claims', href: '/claims', icon: 'wallet' },
        { label: 'Settlement', key: 'nav.settlement', href: '/settlement', icon: 'cash' },
        { label: 'Diagnosis Report', key: 'nav.diagnosis_report', href: '/reports/diagnoses', icon: 'chart' },
        { label: 'ICD-10 Codes', key: 'nav.icd_10_codes', href: '/admin/icd10', icon: 'list', sub: true },
        { label: 'Audit Log', key: 'nav.audit_log', href: '/admin/audit', icon: 'chart' },
        { label: 'Member balances', key: 'nav.ledger', href: '/admin/ledger', icon: 'cash' },
        { label: 'Service price adjustments', key: 'nav.price_adjust', href: '/admin/price-adjustments', icon: 'tag' },
        { label: 'Assistant Transcripts', key: 'nav.assistant_transcripts', href: '/admin/assistant-log', icon: 'spark' },
      ],
    });
    groups.push({
      title: 'Network & Pricing', key: 'nav_group.network_pricing',
      items: [
        { label: 'Network & Pricing', key: 'nav.network_and_pricing', href: '/admin/network', icon: 'tag' },
        { label: 'Network Providers', key: 'nav.network_providers', href: '/admin/providers', icon: 'building' },
        { label: 'Price Lists', key: 'nav.price_lists', href: '/admin/prices', icon: 'tag' },
        { label: 'Service Catalog', key: 'nav.service_catalog', href: '/admin/services', icon: 'list' },
        { label: 'Payments', key: 'nav.payments', href: '/payments', icon: 'cash' },
      ],
    });
  }

  // Admin and network group for any account with permission (not for members/or regular providers)
  if (!['member', 'provider'].includes(user.role)) {
    groups.push({
      title: 'Administration & Network', key: 'nav_group.administration_network',
      items: [
        { label: 'Overview', key: 'nav.overview', href: '/admin', icon: 'home', exact: true },
        { label: 'Network Providers', key: 'nav.network_providers', href: '/admin/providers', icon: 'building' },
        { label: 'Price Lists', key: 'nav.price_lists', href: '/admin/prices', icon: 'tag' },
        { label: 'Service Catalog', key: 'nav.service_catalog', href: '/admin/services', icon: 'list' },
        { label: 'Users & Permissions', key: 'nav.users_permissions', href: '/admin/users', icon: 'users' },
        { label: 'Audit Log', key: 'nav.audit_log', href: '/admin/audit', icon: 'chart' },
        { label: 'Assistant Transcripts', key: 'nav.assistant_transcripts', href: '/admin/assistant-log', icon: 'spark' },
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
    '/admin/network': ['network', 'view'],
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

  if (groups.length) groups.push({ title: 'My Account', key: 'nav_group.my_account', items: [assistant, bell] });

  const isActive = (item) => {
    if (!currentPath) return false;
    if (item.exact) return currentPath === item.href;
    return currentPath === item.href || currentPath.startsWith(item.href + '/');
  };
  for (const g of kept) for (const it of g.items) it.active = isActive(it);
  return kept;
}
