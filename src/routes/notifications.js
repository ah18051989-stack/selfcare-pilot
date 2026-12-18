import express from 'express';
import { q } from '../db/index.js';
import { requireAuth } from '../lib/auth.js';
import { nowIso } from '../lib/dates.js';
import { id, safeBack } from '../lib/validate.js';

export default function notificationRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/', (req, res) => {
    const items = q.all(db, 'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', req.user.id);
    res.render('notifications', { title: 'Notifications', items });
  });

  r.post('/:id/read', (req, res) => {
    const nid = id(req.params.id, { field: 'notification' });
    q.run(db, 'UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL', nowIso(), nid, req.user.id);
    const row = q.get(db, 'SELECT link FROM notifications WHERE id = ? AND user_id = ?', nid, req.user.id);
    res.redirect(303, safeBack(row?.link, '/notifications'));
  });

  r.post('/read-all', (req, res) => {
    q.run(db, 'UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', nowIso(), req.user.id);
    res.redirect(303, '/notifications');
  });

  return r;
}
