import { openDb, q } from '../src/db/index.js';
import fs from 'fs';
const db = openDb('live', { databaseUrl: fs.readFileSync('/tmp/dburl.txt','utf8').trim(), driver: 'pg' });
const one = (sql) => q.get(db, sql);
console.log('requests', JSON.stringify(one(`SELECT COUNT(*) AS total,
  SUM(CASE WHEN decided_at IS NULL THEN 1 ELSE 0 END) AS no_decided,
  SUM(CASE WHEN received_at IS NULL THEN 1 ELSE 0 END) AS no_received,
  SUM(CASE WHEN started_at IS NULL THEN 1 ELSE 0 END) AS no_started,
  SUM(CASE WHEN delivered_at IS NULL THEN 1 ELSE 0 END) AS no_delivered,
  SUM(CASE WHEN member_confirmed_at IS NULL THEN 1 ELSE 0 END) AS no_confirmed,
  SUM(CASE WHEN decided_by IS NULL THEN 1 ELSE 0 END) AS no_decided_by,
  SUM(CASE WHEN received_by IS NULL THEN 1 ELSE 0 END) AS no_received_by,
  SUM(CASE WHEN delivered_by IS NULL THEN 1 ELSE 0 END) AS no_delivered_by
  FROM approval_requests`)));
console.log('claims', JSON.stringify(one(`SELECT COUNT(*) AS total,
  SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END) AS rejected,
  SUM(CASE WHEN calculated_at IS NULL THEN 1 ELSE 0 END) AS no_calculated,
  SUM(CASE WHEN calculated_by IS NULL THEN 1 ELSE 0 END) AS no_calculated_by FROM claims`)));
console.log('visits', JSON.stringify(one(`SELECT COUNT(*) AS total, SUM(CASE WHEN status='closed' THEN 1 ELSE 0 END) AS closed FROM visits`)));
console.log('audit', JSON.stringify(q.all(db, `SELECT action, COUNT(*) AS c FROM audit_events GROUP BY action ORDER BY c DESC`)));
console.log('claim.created match', JSON.stringify(one(`SELECT COUNT(*) AS c FROM claims cl JOIN audit_events a ON a.entity='claim' AND a.entity_id = CAST(cl.id AS TEXT) AND a.action='claim.created'`)));
console.log('claim.rejected match', JSON.stringify(one(`SELECT COUNT(*) AS c FROM claims cl JOIN audit_events a ON a.entity='claim' AND a.entity_id = CAST(cl.id AS TEXT) AND a.action='claim.rejected'`)));
console.log('service.started match', JSON.stringify(one(`SELECT COUNT(*) AS c FROM approval_requests r JOIN audit_events a ON a.entity='approval_request' AND a.entity_id = CAST(r.id AS TEXT) AND a.action='service.started'`)));
console.log('visit.closed match', JSON.stringify(one(`SELECT COUNT(*) AS c FROM visits v JOIN audit_events a ON a.entity='visit' AND a.entity_id = CAST(v.id AS TEXT) AND a.action='visit.closed'`)));
