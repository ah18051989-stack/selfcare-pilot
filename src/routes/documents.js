import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { requirePerm } from '../lib/perms.js';
import { audit, notify, notifyRole, notifyProvider } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { providerScope } from '../lib/pricing.js';
import { text, id, oneOf, HttpError, safeBack } from '../lib/validate.js';

export const DOC_TYPES = {
  medical_report: 'تقرير طبي',
  lab_result: 'نتيجة تحاليل',
  imaging: 'أشعة',
  invoice: 'فاتورة',
  id_card: 'إثبات هوية',
  other: 'مستند آخر',
};

export const DOC_STATUS = {
  requested: 'مطلوب',
  received: 'مستلم',
  accepted: 'مقبول',
  rejected: 'مرفوض',
};

export const docsFor = (db, entityType, entityId) => q.all(db, `SELECT d.*, u.full_name AS uploader_name, r.full_name AS reviewer_name
  FROM documents d
  LEFT JOIN users u ON u.id = d.uploaded_by
  LEFT JOIN users r ON r.id = d.reviewed_by
  WHERE d.entity_type = ? AND d.entity_id = ?
  ORDER BY CASE d.status WHEN 'requested' THEN 0 WHEN 'received' THEN 1 ELSE 2 END, d.created_at DESC, d.id DESC`,
entityType, entityId);

// بيرجّع الطلب/المطالبة لو الحساب مسموح له يشوفها، وإلا 404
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
      title: 'الوثائق',
      rows, counts: counts || {}, status, DOC_TYPES, DOC_STATUS,
      canReview: ['approvals', 'claims', 'admin'].includes(u.role),
    });
  });

  // إضافة مستند (المشترك أو مقدم الخدمة بيرفع مستند على طلب/مطالبة، أو الموافقات بتطلب مستند)
  r.post('/', requirePerm('documents', 'create'), (req, res) => {
    const entityType = oneOf(req.body.entity_type, ['request', 'claim'], { field: 'نوع الكيان' });
    const entityId = id(req.body.entity_id, { field: 'رقم الطلب/المطالبة' });
    const docType = oneOf(req.body.doc_type, Object.keys(DOC_TYPES), { field: 'نوع المستند' });
    const title = text(req.body.title, { field: 'اسم المستند', max: 140, min: 3 });
    const reference = String(req.body.reference || '').trim().slice(0, 140) || null;
    const note = String(req.body.note || '').trim().slice(0, 500) || null;
    const asRequest = String(req.body.as_request || '') === '1';

    const entity = loadEntityForUser(db, req.user, entityType, entityId);
    if (!entity) throw new HttpError(404, 'الطلب أو المطالبة غير موجودة.');
    if (asRequest && !['approvals', 'claims', 'admin'].includes(req.user.role)) {
      throw new HttpError(403, 'طلب المستندات من صلاحيات قسم الموافقات أو الكليمز.');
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
            title: `مطلوب مستند على الطلب ${entity.request_no}`,
            body: `${DOC_TYPES[docType]}: ${title}${note ? ' — ' + note : ''}`,
            link: `/member/requests/${entity.id}`,
          });
          notifyProvider(db, entity.provider_id, {
            title: `مستند مطلوب على الطلب ${entity.request_no}`,
            body: `${DOC_TYPES[docType]}: ${title}`,
            link: `/portal/requests/${entity.id}`,
          });
        } else {
          notify(db, entity.member_id, {
            title: `مطلوب مستند على المطالبة ${entity.claim_no}`,
            body: `${DOC_TYPES[docType]}: ${title}`,
            link: '/member/claims',
          });
          notifyProvider(db, entity.provider_id, {
            title: `مستند مطلوب على المطالبة ${entity.claim_no}`,
            body: `${DOC_TYPES[docType]}: ${title}`,
            link: `/portal/claims/${entity.id}`,
          });
        }
      } else {
        notifyRole(db, entityType === 'request' ? 'approvals' : 'claims', {
          title: `مستند جديد على ${entityType === 'request' ? 'الطلب' : 'المطالبة'} ${entityType === 'request' ? entity.request_no : entity.claim_no}`,
          body: `${DOC_TYPES[docType]}: ${title} — مرفوع من ${req.user.full_name}`,
          link: entityType === 'request' ? `/approvals/${entity.id}` : `/claims/${entity.id}`,
        });
      }
      audit(db, req.user.id, asRequest ? 'document.requested' : 'document.added', 'document', row.lastId,
        { entityType, entityId, docType, title });
      return row.lastId;
    });

    setFlash(db, req, asRequest ? `تم تسجيل طلب المستند «${title}».` : `تم إضافة المستند «${title}».`);
    res.redirect(303, safeBack(req.body.back, '/documents'));
  });

  // مراجعة مستند: قبول/رفض (الموافقات أو الكليمز)
  r.post('/:id/status', requirePerm('documents', 'edit'), (req, res) => {
    if (!['approvals', 'claims', 'admin'].includes(req.user.role)) {
      throw new HttpError(403, 'مراجعة المستندات من صلاحيات قسم الموافقات أو الكليمز.');
    }
    const did = id(req.params.id, { field: 'المستند' });
    const status = oneOf(req.body.status, ['received', 'accepted', 'rejected'], { field: 'الحالة' });
    const note = String(req.body.note || '').trim().slice(0, 500) || null;
    const doc = q.get(db, 'SELECT * FROM documents WHERE id = ?', did);
    if (!doc) throw new HttpError(404, 'المستند غير موجود.');
    if (doc.status === 'requested') {
      throw new HttpError(409, 'المستند لسه مطلوب — مايتراجعش قبل ما صاحبه يرفعه.');
    }
    q.run(db, `UPDATE documents SET status = ?, note = COALESCE(?, note), reviewed_by = ?, reviewed_at = ? WHERE id = ?`,
      status, note, req.user.id, nowIso(), did);
    audit(db, req.user.id, `document.${status}`, 'document', did, { note });

    const entity = doc.entity_type === 'request'
      ? q.get(db, 'SELECT ar.*, ar.request_no AS no FROM approval_requests ar WHERE ar.id = ?', doc.entity_id)
      : q.get(db, 'SELECT c.*, c.claim_no AS no FROM claims c WHERE c.id = ?', doc.entity_id);
    if (entity) {
      notify(db, entity.member_id, {
        title: `تحديث مستند على ${doc.entity_type === 'request' ? 'الطلب' : 'المطالبة'} ${entity.no}`,
        body: `${doc.title}: ${status === 'accepted' ? 'تم قبول المستند' : status === 'rejected' ? 'المستند مرفوض' : 'تم استلام المستند'}${note ? ' — ' + note : ''}`,
        link: doc.entity_type === 'request' ? `/member/requests/${entity.id}` : '/member/claims',
      });
    }
    setFlash(db, req, `تم تحديث حالة المستند «${doc.title}».`);
    res.redirect(303, req.body.back || '/documents');
  });

  return r;
}
