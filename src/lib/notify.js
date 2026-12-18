import { q } from '../db/index.js';
import { nowIso } from './dates.js';

export function notify(db, userId, { title, body, link = null }) {
  if (!userId) return;
  q.run(db, 'INSERT INTO notifications (user_id, title, body, link, created_at) VALUES (?,?,?,?,?)',
    userId, title, body, link, nowIso());
}

export function notifyRole(db, role, payload) {
  const users = q.all(db, 'SELECT id FROM users WHERE role = ? AND active = 1', role);
  for (const u of users) notify(db, u.id, payload);
}

export function unreadCount(db, userId) {
  const row = q.get(db, 'SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL', userId);
  return Number(row?.c || 0);
}

export function audit(db, actorId, action, entity, entityId, details) {
  q.run(db, 'INSERT INTO audit_events (actor_id, action, entity, entity_id, details, created_at) VALUES (?,?,?,?,?,?)',
    actorId || null, action, entity || null, entityId === undefined || entityId === null ? null : String(entityId),
    details ? JSON.stringify(details) : null, nowIso());
}

// Notify the provider accounts (and the parent account when the doctor belongs to a hospital)
export function notifyProvider(db, providerId, payload, { includeParent = true } = {}) {
  if (!providerId) return;
  const ids = [Number(providerId)];
  if (includeParent) {
    const row = q.get(db, 'SELECT parent_id FROM providers WHERE id = ?', providerId);
    if (row && row.parent_id) ids.push(Number(row.parent_id));
  }
  const marks = ids.map(() => '?').join(',');
  const users = q.all(db, `SELECT id FROM users WHERE role = 'provider' AND active = 1 AND provider_id IN (${marks})`, ...ids);
  for (const u of users) notify(db, u.id, payload);
}
