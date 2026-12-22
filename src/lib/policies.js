import { q } from '../db/index.js';
import { nowIso } from './dates.js';
import { createClaimForRequest } from './preauth.js';
import { notify } from './notify.js';

// ===== Companies and their policies =====
// A member belongs to one policy. The account works only while the policy is valid, and the
// contract (policy_coverages) decides what is covered. A non-covered service can be opened
// through an exception approved by the policy owner and paid out of the policy pool.

export const POLICY_STATUS = {
  active: 'Active',
  expired: 'Expired',
  suspended: 'Suspended',
};

export const COVERAGE_LABEL = {
  covered: 'Covered',
  excluded: 'Not covered',
};

export const todayIso = () => new Date().toISOString().slice(0, 10);

export const policyById = (db, id) => (id ? q.get(db, 'SELECT * FROM policies WHERE id = ?', id) : null);

// The policy state right now: the stored status, plus the dates.
export function policyState(policy, onDate = todayIso()) {
  if (!policy) return 'missing';
  if (policy.status === 'suspended') return 'suspended';
  if (String(policy.end_date) < String(onDate)) return 'expired';
  if (String(policy.start_date) > String(onDate)) return 'not_started';
  return 'active';
}

// The policy attached to a member account, or null.
export function memberPolicy(db, memberId) {
  const row = q.get(db, `
    SELECT p.*, c.name AS company_name, u.gender AS member_gender, u.full_name AS member_name
    FROM users u
    JOIN policies p ON p.id = u.policy_id
    LEFT JOIN companies c ON c.id = p.company_id
    WHERE u.id = ?`, memberId);
  return row || null;
}

// Renewal: when the end date has passed and auto_renew is on, the term extends by its length.
export function renewIfDue(db, policy) {
  if (!policy || !policy.auto_renew || policy.status === 'suspended') return policy;
  let current = policy;
  let guard = 0;
  while (policyState(current) === 'expired' && guard < 24) {
    const months = Number(current.term_months) || 12;
    const end = new Date(`${String(current.end_date).slice(0, 10)}T00:00:00Z`);
    const nextEnd = new Date(end);
    nextEnd.setUTCMonth(nextEnd.getUTCMonth() + months);
    const nextStart = new Date(end);
    nextStart.setUTCDate(nextStart.getUTCDate() + 1);
    q.run(db, 'UPDATE policies SET start_date = ?, end_date = ?, updated_at = ? WHERE id = ?',
      nextStart.toISOString().slice(0, 10), nextEnd.toISOString().slice(0, 10), nowIso(), current.id);
    q.run(db, `INSERT INTO audit_events (actor_id, action, entity, details, created_at)
               VALUES (?,?,?,?,?)`, null, 'policy.renewed', 'policy', JSON.stringify({
      policy_no: current.policy_no, from: current.end_date, to: nextEnd.toISOString().slice(0, 10),
    }), nowIso());
    current = policyById(db, current.id);
    guard += 1;
  }
  return current;
}

// ===== Coverage =====
// A service rule beats a category rule. Anything without a rule is not covered (safe default).
export function coverageFor(db, policyId, service) {
  if (!policyId || !service) return { covered: false, reason: 'No policy on the account.' };
  const rows = q.all(db, `
    SELECT * FROM policy_coverages
    WHERE policy_id = ? AND (
      (scope = 'service' AND service_id = ?) OR (scope = 'category' AND category = ?)
    )`, policyId, service.id, service.category);
  const serviceRule = rows.find((r) => r.scope === 'service');
  if (serviceRule) {
    return {
      covered: serviceRule.coverage === 'covered',
      rule: serviceRule,
      reason: serviceRule.note || (serviceRule.coverage === 'covered' ? 'Covered by the policy.' : 'Excluded by the policy.'),
    };
  }
  const categoryRule = rows.find((r) => r.scope === 'category');
  if (categoryRule) {
    return {
      covered: categoryRule.coverage === 'covered',
      rule: categoryRule,
      reason: categoryRule.note || (categoryRule.coverage === 'covered' ? 'Covered by the policy.' : 'Excluded by the policy.'),
    };
  }
  return { covered: false, rule: null, reason: 'This service is not listed in the policy contract.' };
}

// ===== Gates =====
// The account can trade only while its policy is valid.
export function assertPolicyActive(db, memberId) {
  const policy = memberPolicy(db, memberId);
  if (!policy) return null; // accounts without a policy keep working as before
  const renewed = renewIfDue(db, policy);
  const state = policyState(renewed);
  if (state === 'active') return renewed;
  const err = new Error(state === 'expired'
    ? `Policy ${renewed.policy_no} expired on ${renewed.end_date}. New requests cannot be raised on this account.`
    : state === 'suspended'
      ? `Policy ${renewed.policy_no} is suspended. New requests cannot be raised on this account.`
      : `Policy ${renewed.policy_no} starts on ${renewed.start_date}. New requests cannot be raised before that.`);
  err.status = 403;
  throw err;
}

// Women-only service requested for a male member: the request is auto-rejected with a clear reason.
export const genderBlocked = (service, member) =>
  Boolean(service && member) && String(service.gender_restriction || 'any') === 'female' && String(member.gender || '') === 'male';

// Women-only services are refused for a male member with a clear message.
export function assertGenderAllowed(service, member) {
  if (!service || !member) return;
  if (String(service.gender_restriction || 'any') === 'female' && String(member.gender || '') === 'male') {
    const err = new Error(`${service.name} is a women-only service and cannot be requested on this account.`);
    err.status = 400;
    throw err;
  }
}

// An approved, unused exception opens a non-covered service for this member.
export function approvedExceptionFor(db, { policyId, memberId, serviceId }) {
  if (!policyId) return null;
  return q.get(db, `
    SELECT * FROM policy_exceptions
    WHERE policy_id = ? AND member_id = ? AND service_id = ? AND status = 'approved'
    ORDER BY id DESC LIMIT 1`, policyId, memberId, serviceId);
}

// The full check used before a service is requested or added to an encounter.
// A service outside the contract does not fail outright: the request waits for the policy owner
// to approve a one-off exception tied to that request.
export function assertServiceAllowed(db, { service, member }) {
  assertGenderAllowed(service, member);
  const policy = memberPolicy(db, member.id);
  if (!policy) return { covered: true, needsException: false, policy: null, coverage: null };
  assertPolicyActive(db, member.id);
  const coverage = coverageFor(db, policy.id, service);
  if (coverage.covered) return { covered: true, needsException: false, policy, coverage };
  return { covered: false, needsException: true, policy, coverage };
}

// ===== Exceptions =====
export function createExceptionRequest(db, { policyId, memberId, serviceId, requestId = null, amountPiasters = 0, reason = null }) {
  const now = nowIso();
  const ins = q.run(db, `INSERT INTO policy_exceptions
    (policy_id, member_id, service_id, request_id, amount_piasters, status, reason, created_at)
    VALUES (?,?,?,?,?, 'pending', ?, ?)`,
  policyId, memberId, serviceId, requestId, amountPiasters, reason, now);
  return { id: ins.lastId };
}

export function decideException(db, { exceptionId, status, userId, reason = null }) {
  const row = q.get(db, 'SELECT * FROM policy_exceptions WHERE id = ?', exceptionId);
  if (!row) return null;
  if (row.status !== 'pending') return row;
  const policy = policyById(db, row.policy_id);
  const now = nowIso();
  if (status === 'approved') {
    const pool = Number(policy.pool_piasters) || 0;
    const used = Number(policy.pool_used_piasters) || 0;
    const amount = Number(row.amount_piasters) || 0;
    if (used + amount > pool) {
      const err = new Error('The policy pool does not have enough left for this exception.');
      err.status = 409;
      throw err;
    }
    q.run(db, 'UPDATE policies SET pool_used_piasters = ?, updated_at = ? WHERE id = ?', used + amount, now, policy.id);
  }
  q.run(db, 'UPDATE policy_exceptions SET status = ?, decided_by = ?, decided_at = ?, reason = COALESCE(?, reason) WHERE id = ?',
    status, userId, now, reason, exceptionId);

  // The exception belongs to one request: approving it approves the request, rejecting it rejects the request.
  let claimNo = null;
  if (row.request_id) {
    const request = q.get(db, 'SELECT * FROM approval_requests WHERE id = ?', row.request_id);
    if (request && request.status === 'pending') {
      const decision = status === 'approved'
        ? `Policy exception approved by the policy owner — ${policy.policy_no}.`
        : `Policy exception rejected by the policy owner${reason ? `: ${reason}` : '.'}`;
      q.run(db, 'UPDATE approval_requests SET status = ?, decided_by = ?, decided_at = ?, decision_reason = ?, updated_at = ? WHERE id = ?',
        status === 'approved' ? 'approved' : 'rejected', userId, now, decision, now, request.id);
      if (status === 'approved') {
        const claim = createClaimForRequest(db, {
          requestId: request.id, memberId: request.member_id, providerId: request.provider_id,
          serviceId: request.service_id, unitPrice: Number(request.unit_price_piasters || request.estimated_amount_piasters || 0),
          userId,
        });
        claimNo = claim.claimNo;
      }
      notify(db, request.member_id, {
        title: status === 'approved'
          ? `Your request ${request.request_no} was approved`
          : `Your request ${request.request_no} was rejected`,
        body: status === 'approved'
          ? `The policy owner approved an exception from the policy pool${claimNo ? ` and claim ${claimNo} was created` : ''}.`
          : `The policy owner rejected the exception request${reason ? `: ${reason}` : '.'}`,
        link: '/member/requests',
      });
    }
  }

  q.run(db, `INSERT INTO audit_events (actor_id, action, entity, details, created_at) VALUES (?,?,?,?,?)`,
    userId, `policy.exception_${status}`, 'policy_exception',
    JSON.stringify({ exception_id: exceptionId, policy_no: policy.policy_no, request_id: row.request_id, amount: Number(row.amount_piasters), claimNo }), now);
  return q.get(db, 'SELECT * FROM policy_exceptions WHERE id = ?', exceptionId);
}

// Tell the policy owner's account(s) that something needs them.
export function notifyPolicyOwner(db, policyId, { title, body, link = '/policy' }) {
  const owners = q.all(db, `SELECT u.id FROM users u
    JOIN policies p ON p.id = u.policy_id
    WHERE u.policy_id = ? AND u.role = 'policy_owner' AND u.active = 1`, policyId);
  for (const owner of owners) {
    notify(db, owner.id, { title, body, link });
  }
  return owners.length;
}

export const policyExceptions = (db, policyId, status = null) => (status
  ? q.all(db, `SELECT e.*, u.full_name AS member_name, s.name AS service_name, s.code AS service_code
               FROM policy_exceptions e JOIN users u ON u.id = e.member_id JOIN services s ON s.id = e.service_id
               WHERE e.policy_id = ? AND e.status = ? ORDER BY e.created_at DESC`, policyId, status)
  : q.all(db, `SELECT e.*, u.full_name AS member_name, s.name AS service_name, s.code AS service_code
               FROM policy_exceptions e JOIN users u ON u.id = e.member_id JOIN services s ON s.id = e.service_id
               WHERE e.policy_id = ? ORDER BY e.created_at DESC`, policyId));
