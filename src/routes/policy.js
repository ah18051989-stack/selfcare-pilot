import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { audit, notify, notifyRole } from '../lib/notify.js';
import { requireRole } from '../lib/auth.js';
import { id, text, oneOf, HttpError } from '../lib/validate.js';
import { formatEGP } from '../lib/money.js';
import { msgFor } from '../i18n/index.js';
import { SUBSCRIBER_TYPES, SUBSCRIBER_LABEL_KEY, countByType } from '../lib/subscribers.js';
import {
  memberPolicy, policyState, POLICY_STATUS, policyExceptions, decideException, renewIfDue,
} from '../lib/policies.js';

// ===== The policy owner's portal =====
// The owner of a policy sees how its members consume it and decides on exceptions
// from the policy pool. Everything here is scoped to the owner's own policy.
export default function policyRoutes(db) {
  const r = express.Router();
  r.use('/policy', requireRole('policy_owner', 'admin'));

  const policyOf = (user) => {
    const policy = user.policy_id ? q.get(db, 'SELECT * FROM policies WHERE id = ?', user.policy_id) : null;
    return policy ? renewIfDue(db, policy) : null;
  };

  r.get('/policy', (req, res) => {
    const policy = policyOf(req.user);
    if (!policy) {
      return res.status(404).render('error', {
        title: 'No policy', code: 404,
        message: 'This account is not linked to a policy yet. Ask the system administrator.',
      });
    }
    const company = q.get(db, 'SELECT * FROM companies WHERE id = ?', policy.company_id);
    const members = q.all(db, `
      SELECT u.id, u.full_name, u.employee_no, u.gender, u.active, u.subscriber_type, u.principal_employee_no,
             u.show_coverage_limits
      FROM users u WHERE u.policy_id = ? AND u.role = 'member'
      ORDER BY CASE u.subscriber_type WHEN 'employee' THEN 0 WHEN 'retiree' THEN 1 ELSE 2 END, u.full_name`, policy.id);
    const spend = q.get(db, `
      SELECT COUNT(*) AS claims,
             COALESCE(SUM(c.net_payable_piasters), 0) AS net_payable,
             COALESCE(SUM(c.patient_share_piasters), 0) AS patient_share
      FROM claims c JOIN users u ON u.id = c.member_id
      WHERE u.policy_id = ?`, policy.id);
    const byCategory = q.all(db, `
      SELECT s.category, COUNT(*) AS claims,
             COALESCE(SUM(c.net_payable_piasters), 0) AS net_payable,
             COALESCE(SUM(c.patient_share_piasters), 0) AS patient_share
      FROM claims c JOIN users u ON u.id = c.member_id JOIN services s ON s.id = c.service_id
      WHERE u.policy_id = ?
      GROUP BY s.category ORDER BY net_payable DESC`, policy.id);
    const exceptions = policyExceptions(db, policy.id);
    const pending = exceptions.filter((e) => e.status === 'pending');
    const coverage = q.all(db, 'SELECT * FROM policy_coverages WHERE policy_id = ? ORDER BY scope, category, service_id', policy.id);
    res.render('policy/dashboard', {
      title: 'Policy', policy, company, members, spend, byCategory, exceptions, pending, coverage,
      state: policyState(policy), POLICY_STATUS, formatEGP,
      typeCounts: countByType(members), SUBSCRIBER_TYPES, SUBSCRIBER_LABEL_KEY,
    });
  });

  // ===== صلاحية المشترك: يشوف حدود التغطية ولا لأ =====
  // صاحب الوثيقة بس هو اللي بيمنحها أو يسحبها، ولكل مشترك على حدة.
  r.post('/policy/members/:id/limits', (req, res) => {
    const policy = policyOf(req.user);
    if (!policy) throw new HttpError(404, 'No policy is linked to this account.');
    const memberId = id(req.params.id, { field: 'member' });
    const member = q.get(db, "SELECT * FROM users WHERE id = ? AND policy_id = ? AND role = 'member'", memberId, policy.id);
    if (!member) throw new HttpError(404, 'This member is not on your policy.');
    const allow = String(req.body.allow) === '1';
    q.run(db, 'UPDATE users SET show_coverage_limits = ? WHERE id = ?', allow ? 1 : 0, member.id);
    audit(db, req.user.id, allow ? 'limits_visible' : 'limits_hidden', 'user', member.id, null);
    setFlash(db, req, msgFor(req)(allow ? 'policy.limits_permission_granted' : 'policy.limits_permission_removed'), 'ok');
    res.redirect('/policy');
  });

  r.get('/policy/exceptions', (req, res) => {
    const policy = policyOf(req.user);
    if (!policy) return res.redirect(303, '/policy');
    const status = ['pending', 'approved', 'rejected'].includes(String(req.query.status))
      ? String(req.query.status) : null;
    const rows = policyExceptions(db, policy.id, status);
    res.render('policy/exceptions', { title: 'Policy exceptions', policy, rows, status, POLICY_STATUS });
  });

  r.post('/policy/exceptions/:id/decide', (req, res) => {
    const policy = policyOf(req.user);
    if (!policy) return res.redirect(303, '/policy');
    const exId = id(req.params.id, { field: 'exception' });
    const row = q.get(db, 'SELECT * FROM policy_exceptions WHERE id = ? AND policy_id = ?', exId, policy.id);
    if (!row) throw new HttpError(404, 'Exception not found on your policy.');
    const action = oneOf(req.body.action, ['approve', 'reject'], { field: 'decision' });
    const reason = String(req.body.reason || '').trim().slice(0, 400) || null;
    if (action === 'reject' && !reason) throw new HttpError(400, 'Write the reason for rejecting the exception.');
    try {
      const updated = tx(db, () => decideException(db, {
        exceptionId: exId, status: action === 'approve' ? 'approved' : 'rejected', userId: req.user.id, reason,
      }));
      // القرار بيرجع للمشترك وللإدارة الطبية، والفلوس من الوعاء بس مش من رصيد المشترك
      notify(db, row.member_id, {
        title: action === 'approve' ? 'تمت الموافقة على استثناء على وثيقتك' : 'تم رفض طلب الاستثناء',
        body: action === 'approve'
          ? `المبلغ ${formatEGP(row.amount_piasters)} اتغطى من وعاء الاستثناءات${reason ? ' — ' + reason : ''}.`
          : (reason || ''),
        link: '/member/requests',
      });
      notifyRole(db, 'approvals', {
        title: action === 'approve' ? 'صاحب الوثيقة وافق على استثناء' : 'صاحب الوثيقة رفض استثناء',
        body: `${formatEGP(row.amount_piasters)} — ${reason || ''}`,
        link: `/approvals/${row.request_id || ''}`,
      });
      setFlash(db, req, action === 'approve'
        ? `Exception approved${updated ? '' : ''} — ${formatEGP(row.amount_piasters)} was taken from the policy pool.`
        : 'Exception rejected.');
    } catch (err) {
      setFlash(db, req, err.message, 'error');
    }
    res.redirect(303, '/policy/exceptions');
  });

  return r;
}
