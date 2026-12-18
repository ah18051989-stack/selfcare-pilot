import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { audit, notify, notifyRole, notifyProvider } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { providerScope } from '../lib/pricing.js';
import { text, id, oneOf, HttpError, safeBack } from '../lib/validate.js';

export const DOC_TYPES = {
  medical_report: 'Medical report',
  lab_result: 'Lab result',
  imaging: 'Imaging',
  invoice: 'Invoice',
  id_card: 'ID card',
  other: 'Other document',
};

export const DOC_STATUS = {
  requested: 'Requested',
  received: 'Received',
  accepted: 'Accepted',
  rejected: 'Rejected',
};

export const docsFor = (db, entityType, entityId) => q.all(db, `SELECT d.*, u.full_name AS uploader_name, r.full_name AS reviewer_name
  FROM documents d
  LEFT JOIN users u ON u.id = d.uploaded_by
  LEFT JOIN users r ON r.id = d.reviewed_by
  WHERE d.entity_type = ? AND d.entity_id = ?
  ORDER BY CASE d.status WHEN 'requested' THEN 0 WHEN 'received' THEN 1 ELSE 2 END, d.created_at DESC, d.id DESC`,
entityType, entityId);

// Returns the request/claim when the account may see it, otherwise 404
function loadEntityForUser(db, user, entityType, entityId) {
  if (entityType === 'request') {
    const row = q.get(db, `SELECT ar.*, p.name AS provider_name, m.full_name AS member_name
                           FROM approval_requests ar
                           JOIN providers p ON p.id = ar.provider_id
                           JOIN users m ON m.id = ar.member_id
                           WHERE ar.id = ?`, entityId);
    if (!row) return null;
    if (user.role === 'member' && row.member_id !== user.id) return null;
    if (user.role === 'provider') {
      const scope = providerScope(db, user.provider_id);
      if (!scope.includes(Number(row.provider_id))) return null;
    }
    return row;
  }
  const row = q.get(db, `SELECT c.*, p.name AS provider_name, m.full_name AS member_name
                         FROM claims c
                         JOIN providers p ON p.id = c.provider_id
                         JOIN users m ON m.id = c.member_id
                         WHERE c.id = ?`, entityId);
  if (!row) return null;
  if (user.role === 'member' && row.member_id !== user.id) return null;
  if (user.role === 'provider') {
    const scope = providerScope(db, user.provider_id);
    if (!scope.includes(Number(row.provider_id))) return null;
  }
  return row;
}

export default function documentRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.use(requirePerm('documents', 'view'));

  r.get('/', (req, res) => {
    const u = req.user;
    const filters = [];
    const params = [];
    let join = `FROM documents d
                LEFT JOIN approval_requests ar ON d.entity_type = 'request' AND ar.id = d.entity_id
                LEFT JOIN claims c ON d.entity_type = 'claim' AND c.id = d.entity_id`;

    if (u.role === 'member') {
      filters.push(`((d.entity_type = 'request' AND ar.member_id = ?) OR (d.entity_type = 'claim' AND c.member_id = ?))`);
      params.push(u.id, u.id);
    } else if (u.role === 'provider') {
      const scope = providerScope(db, u.provider_id);
      const m = scope.map(() => '?').join(',');
      filters.push(`((d.entity_type = 'request' AND ar.provider_id IN (${m})) OR (d.entity_type = 'claim' AND c.provider_id IN (${m})))`);
      params.push(...scope, ...scope);
    }
    const status = ['requested', 'received', 'accepted', 'rejected'].includes(String(req.query.status))
      ? String(req.query.status) : '';
    if (status) { filters.push('d.status = ?'); params.push(status); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = q.all(db, `SELECT d.*,
        COALESCE(ar.request_no, c.claim_no) AS entity_no,
        COALESCE(ar.member_id, c.member_id) AS member_id,
        COALESCE(ar.provider_id, c.provider_id) AS provider_id,
        mb.full_name AS member_name, pv.name AS provider_name
      ${join}
      LEFT JOIN users mb ON mb.id = COALESCE(ar.member_id, c.member_id)
      LEFT JOIN providers pv ON pv.id = COALESCE(ar.provider_id, c.provider_id)
      ${where}
      ORDER BY CASE d.status WHEN 'requested' THEN 0 WHEN 'received' THEN 1 ELSE 2 END, d.created_at DESC, d.id DESC
      LIMIT 200`, ...params);
    const counts = q.get(db, `SELECT
        SUM(CASE WHEN status = 'requested' THEN 1 ELSE 0 END) AS requested,
        SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END) AS received,
        SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
      FROM documents`);
    res.render('documents/list', {
      title: 'Documents',
      rows, counts: counts || {}, status, DOC_TYPES, DOC_STATUS,
      canReview: ['approvals', 'claims', 'admin'].includes(u.role),
    });
  });

  // Add a document (a member or provider uploads on a request/claim, or Approvals requests one)
  r.post('/', requirePerm('documents', 'create'), (req, res) => {
    const entityType = oneOf(req.body.entity_type, ['request', 'claim'], { field: 'entity type' });
    const entityId = id(req.body.entity_id, { field: 'request/claim number' });
    const docType = oneOf(req.body.doc_type, Object.keys(DOC_TYPES), { field: 'document type' });
    const title = text(req.body.title, { field: 'document name', max: 140, min: 3 });
    const reference = String(req.body.reference || '').trim().slice(0, 140) || null;
    const note = String(req.body.note || '').trim().slice(0, 500) || null;
    const asRequest = String(req.body.as_request || '') === '1';

    const entity = loadEntityForUser(db, req.user, entityType, entityId);
    if (!entity) throw new HttpError(404, 'Request or claim not found.');
    if (asRequest && !['approvals', 'claims', 'admin'].includes(req.user.role)) {
      throw new HttpError(403, 'Requesting documents requires the Approvals or Claims permission.');
    }

    const status = asRequest ? 'requested' : 'received';
    const now = nowIso();
    const ins = tx(db, () => {
      const row = q.run(db, `INSERT INTO documents
        (entity_type, entity_id, doc_type, title, status, reference, note,
         requested_by, requested_at, uploaded_by, uploaded_at, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      entityType, entityId, docType, title, status, reference, note,
      asRequest ? req.user.id : null, asRequest ? now : null,
      asRequest ? null : req.user.id, asRequest ? null : now, now);

      if (asRequest) {
        if (entityType === 'request') {
          notify(db, entity.member_id, {
            title: `Document required on request ${entity.request_no}`,
            body: `${DOC_TYPES[docType]}: ${title}${note ? ' — ' + note : ''}`,
            link: `/member/requests/${entity.id}`,
          });
          notifyProvider(db, entity.provider_id, {
            title: `Document required on request ${entity.request_no}`,
            body: `${DOC_TYPES[docType]}: ${title}`,
            link: `/portal/requests/${entity.id}`,
          });
        } else {
          notify(db, entity.member_id, {
            title: `Document required on claim ${entity.claim_no}`,
            body: `${DOC_TYPES[docType]}: ${title}`,
            link: '/member/claims',
          });
          notifyProvider(db, entity.provider_id, {
            title: `Document required on claim ${entity.claim_no}`,
            body: `${DOC_TYPES[docType]}: ${title}`,
            link: `/portal/claims/${entity.id}`,
          });
        }
      } else {
        notifyRole(db, entityType === 'request' ? 'approvals' : 'claims', {
          title: `New document on ${entityType === 'request' ? 'request' : 'claim'} ${entityType === 'request' ? entity.request_no : entity.claim_no}`,
          body: `${DOC_TYPES[docType]}: ${title} — uploaded by ${req.user.full_name}`,
          link: entityType === 'request' ? `/approvals/${entity.id}` : `/claims/${entity.id}`,
        });
      }
      audit(db, req.user.id, asRequest ? 'document.requested' : 'document.added', 'document', row.lastId,
        { entityType, entityId, docType, title });
      return row.lastId;
    });

    setFlash(db, req, asRequest
      ? msgFor(req)('Document request "{title}" recorded.', { title })
      : msgFor(req)('Document "{title}" added.', { title }));
    res.redirect(303, safeBack(req.body.back, '/documents'));
  });

  // Review a document: accept/reject (Approvals or Claims)
  r.post('/:id/status', requirePerm('documents', 'edit'), (req, res) => {
    if (!['approvals', 'claims', 'admin'].includes(req.user.role)) {
      throw new HttpError(403, 'Reviewing documents requires the Approvals or Claims permission.');
    }
    const did = id(req.params.id, { field: 'document' });
    const status = oneOf(req.body.status, ['received', 'accepted', 'rejected'], { field: 'status' });
    const note = String(req.body.note || '').trim().slice(0, 500) || null;
    const doc = q.get(db, 'SELECT * FROM documents WHERE id = ?', did);
    if (!doc) throw new HttpError(404, 'Document not found.');
    if (doc.status === 'requested') {
      throw new HttpError(409, 'The document is still requested — it cannot be reviewed before it is uploaded.');
    }
    q.run(db, `UPDATE documents SET status = ?, note = COALESCE(?, note), reviewed_by = ?, reviewed_at = ? WHERE id = ?`,
      status, note, req.user.id, nowIso(), did);
    audit(db, req.user.id, `document.${status}`, 'document', did, { note });

    const entity = doc.entity_type === 'request'
      ? q.get(db, 'SELECT ar.*, ar.request_no AS no FROM approval_requests ar WHERE ar.id = ?', doc.entity_id)
      : q.get(db, 'SELECT c.*, c.claim_no AS no FROM claims c WHERE c.id = ?', doc.entity_id);
    if (entity) {
      notify(db, entity.member_id, {
        title: `Document update on ${doc.entity_type === 'request' ? 'request' : 'claim'} ${entity.no}`,
        body: `${doc.title}: ${status === 'accepted' ? 'The document was accepted' : status === 'rejected' ? 'The document was rejected' : 'The document was received'}.`,
        link: doc.entity_type === 'request' ? `/member/requests/${entity.id}` : '/member/claims',
      });
    }
    setFlash(db, req, msgFor(req)('Document "{title}" status updated.', { title: doc.title }));
    res.redirect(303, req.body.back || '/documents');
  });

  return r;
}
