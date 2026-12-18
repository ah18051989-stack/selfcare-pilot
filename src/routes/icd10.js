import express from 'express';
import { requireAuth } from '../lib/auth.js';
import { searchIcd10, getIcd10, chapterFor, icd10Data, loadIcd10 } from '../db/icd10.js';
import { q } from '../db/index.js';
import { requirePerm } from '../lib/perms.js';

// ICD-10 reference data: the search endpoint feeds the diagnosis pickers, and the reports screen
// groups encounters by diagnosis code. The code list is local — nothing leaves the server.
export default function icd10Routes(db) {
  const r = express.Router();

  r.get('/icd10/search', requireAuth, (req, res) => {
    const term = String(req.query.q || '').slice(0, 60);
    res.json({ term, results: searchIcd10(db, term, req.query.limit) });
  });

  r.get('/icd10/lookup/:code', requireAuth, (req, res) => {
    const hit = getIcd10(db, req.params.code);
    res.json({ code: req.params.code, found: Boolean(hit), item: hit || null });
  });

  // ===== Diagnosis report: how many encounters and claims per code =====
  r.get('/reports/diagnoses', requirePerm('reports', 'view'), (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 90, 1), 365);
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    // Two sources: coded requests (every request can carry a code) and coded encounters.
    const requestRows = q.all(db, `
      SELECT ar.diagnosis_code AS code, ic.name_en AS name_en, ic.chapter AS chapter,
             COUNT(*) AS requests,
             COUNT(DISTINCT ar.member_id) AS members,
             COALESCE(SUM(c.net_payable_piasters), 0) AS net_payable,
             COALESCE(SUM(c.patient_share_piasters), 0) AS patient_share
      FROM approval_requests ar
      LEFT JOIN icd10_codes ic ON ic.code = ar.diagnosis_code
      LEFT JOIN claims c ON c.approval_request_id = ar.id
      WHERE ar.diagnosis_code IS NOT NULL AND ar.created_at >= ?
      GROUP BY ar.diagnosis_code, ic.name_en, ic.chapter`, `${since}T00:00:00Z`);
    const visitRows = q.all(db, `
      SELECT diagnosis_code AS code, COUNT(*) AS encounters, COUNT(DISTINCT member_id) AS visit_members
      FROM visits WHERE diagnosis_code IS NOT NULL AND visit_date >= ?
      GROUP BY diagnosis_code`, since);
    const byCode = new Map();
    for (const row of requestRows) {
      byCode.set(row.code, {
        code: row.code, name_en: row.name_en, chapter: row.chapter,
        requests: Number(row.requests), encounters: 0,
        members: Number(row.members), net_payable: Number(row.net_payable), patient_share: Number(row.patient_share),
      });
    }
    for (const row of visitRows) {
      const hit = byCode.get(row.code) || {
        code: row.code, name_en: (getIcd10(db, row.code) || {}).name_en || null,
        chapter: (getIcd10(db, row.code) || {}).chapter || null,
        requests: 0, encounters: 0, members: 0, net_payable: 0, patient_share: 0,
      };
      hit.encounters = Number(row.encounters);
      hit.members = Math.max(hit.members, Number(row.visit_members));
      byCode.set(row.code, hit);
    }
    const rows = [...byCode.values()].sort((a, b) => (b.requests + b.encounters) - (a.requests + a.encounters) || a.code.localeCompare(b.code));
    const totals = rows.reduce((acc, row) => ({
      requests: acc.requests + row.requests,
      encounters: acc.encounters + row.encounters,
      netPayable: acc.netPayable + row.net_payable,
      patientShare: acc.patientShare + row.patient_share,
    }), { requests: 0, encounters: 0, netPayable: 0, patientShare: 0 });
    const codedRequests = q.get(db, 'SELECT COUNT(*) AS n FROM approval_requests WHERE diagnosis_code IS NOT NULL AND created_at >= ?', `${since}T00:00:00Z`);
    const allRequests = q.get(db, 'SELECT COUNT(*) AS n FROM approval_requests WHERE created_at >= ?', `${since}T00:00:00Z`);
    const coded = q.get(db, 'SELECT COUNT(*) AS n FROM visits WHERE diagnosis_code IS NOT NULL AND visit_date >= ?', since);
    const all = q.get(db, 'SELECT COUNT(*) AS n FROM visits WHERE visit_date >= ?', since);
    res.render('reports/diagnoses', {
      title: 'Diagnosis report', rows, totals, days, since,
      codedCount: Number(coded.n), visitCount: Number(all.n),
      codedRequestCount: Number(codedRequests.n), requestCount: Number(allRequests.n),
    });
  });

  // ===== Code list status (admin): how many codes are loaded =====
  r.get('/admin/icd10', requirePerm('reports', 'view'), (req, res) => {
    const stats = q.get(db, 'SELECT COUNT(*) AS total, SUM(CASE WHEN name_ar IS NULL OR name_ar = \'\' THEN 1 ELSE 0 END) AS no_ar FROM icd10_codes');
    const chapters = q.all(db, `SELECT chapter, COUNT(*) AS n FROM icd10_codes GROUP BY chapter ORDER BY chapter`);
    const sample = q.all(db, 'SELECT code, name_en, chapter FROM icd10_codes ORDER BY code LIMIT 12');
    res.render('admin/icd10', {
      title: 'ICD-10 code list', stats, chapters, sample,
      sourceCount: icd10Data().length, chapterFor,
    });
  });

  return r;
}
