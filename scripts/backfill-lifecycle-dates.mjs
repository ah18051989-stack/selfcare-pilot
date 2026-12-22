// ترحيل بيانات: ملى تواريخ/منفّذي المراحل من سجل التدقيق الموجود فقط، من غير أي تخمين.
// أي حقل مالوش دليل في سجل التدقيق يفضل null.
import { openDb, q } from '../src/db/index.js';

const db = openDb('live', { databaseUrl: process.env.DATABASE_URL, driver: 'pg' });

const run = (label, sql) => {
  const r = db.query(sql);
  console.log(label, r.rowCount);
  return r.rowCount;
};

run('claims.created_by', `UPDATE claims c SET created_by = a.actor_id
  FROM audit_events a
  WHERE a.entity = 'claim' AND a.action = 'claim.created' AND a.entity_id = CAST(c.id AS TEXT)
    AND c.created_by IS NULL AND a.actor_id IS NOT NULL`);

run('claims.rejected', `UPDATE claims c SET rejected_at = a.created_at, rejected_by = a.actor_id
  FROM audit_events a
  WHERE a.entity = 'claim' AND a.action = 'claim.rejected' AND a.entity_id = CAST(c.id AS TEXT)
    AND c.rejected_at IS NULL`);

run('approval_requests.started_by', `UPDATE approval_requests r SET started_by = a.actor_id
  FROM audit_events a
  WHERE a.entity = 'approval_request' AND a.action = 'service.started' AND a.entity_id = CAST(r.id AS TEXT)
    AND r.started_by IS NULL AND a.actor_id IS NOT NULL`);

run('visits.closed', `UPDATE visits v SET closed_at = a.created_at, closed_by = a.actor_id
  FROM audit_events a
  WHERE a.entity = 'visit' AND a.action = 'visit.closed' AND a.entity_id = CAST(v.id AS TEXT)
    AND v.closed_at IS NULL`);

const nulls = q.all(db, `SELECT
  (SELECT COUNT(*) FROM approval_requests WHERE received_at IS NULL) AS req_no_received,
  (SELECT COUNT(*) FROM approval_requests WHERE started_at IS NULL) AS req_no_started,
  (SELECT COUNT(*) FROM approval_requests WHERE delivered_at IS NULL) AS req_no_delivered,
  (SELECT COUNT(*) FROM approval_requests WHERE member_confirmed_at IS NULL) AS req_no_confirmed,
  (SELECT COUNT(*) FROM approval_requests WHERE decided_at IS NULL) AS req_no_decided,
  (SELECT COUNT(*) FROM claims WHERE created_by IS NULL) AS claim_no_created_by,
  (SELECT COUNT(*) FROM visits WHERE status = 'closed' AND closed_at IS NULL) AS visit_closed_no_date`);
console.log('nulls', JSON.stringify(nulls[0]));
process.exit(0);
