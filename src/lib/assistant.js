import { q } from '../db/index.js';
import { nowIso } from './dates.js';

// ===== Persona for each assistant, by role =====
export const PERSONAS = {
  member: {
    name: 'Rafiq',
    tagline: 'Your personal care assistant',
    tone: 'Friendly and reassuring, explains simply',
    can: ['Follow up your requests and approvals', 'Raise an approval request or book an appointment', 'Ask the doctor assistant about your encounter results', 'Show your dispenses and your share'],
  },
  provider: {
    name: 'Sanad',
    tagline: 'Provider assistant',
    tone: 'Practical and brief',
    can: ['Open encounters and services with their codes', 'Follow up requests, claims and batches', 'Answer the member assistant with permitted data', 'Write a prescription from the same conversation'],
  },
  approvals: {
    name: 'Hakim',
    tagline: 'Approvals desk assistant',
    tone: 'Precise and neutral',
    can: ['Compare the request with pre-approvals and prices', 'Summarise the member history before deciding', 'Issue and follow up pre-approvals'],
  },
  claims: {
    name: 'Mudaqqiq',
    tagline: 'Claims and payments assistant',
    tone: 'Accounting-minded and clear',
    can: ['Explain the share calculation and net payable', 'Common rejection reasons', 'Prepare a batch payment for a provider'],
  },
  admin: {
    name: 'Raqib',
    tagline: 'Platform administration assistant',
    tone: 'Analytical and calm',
    can: ['Platform and network figures', 'Review account permissions', 'Assistant conversation log'],
  },
};

export const personaFor = (user) => {
  const base = PERSONAS[user.role] || PERSONAS.member;
  const name = user.role === 'provider' && user.provider_type === 'pharmacy'
    ? { ...base, name: 'Awn', tagline: 'Pharmacy assistant' }
    : base;
  return { ...name, owner: user.full_name, role: user.role };
};

// First account linked to a provider (to message the doctor assistant)
export const providerUserFor = (db, providerId) => q.get(db,
  `SELECT u.* FROM users u WHERE u.provider_id = ? AND u.role = 'provider' AND u.active = 1 ORDER BY u.id LIMIT 1`, providerId);

export const loadVisitByCode = (db, code) => q.get(db, 'SELECT * FROM visits WHERE visit_no = ?', String(code || '').trim());

// ===== Reply engine =====
// The engine is swappable: rule-based logic today, an LLM later with a key, without changing the rest of the code.
export const engineName = () => (process.env.ASSISTANT_LLM_KEY ? 'llm' : 'local');

// Local reply: builds an answer from the encounter data within the asking account's permissions
export function localAnswer(db, { viewer, exchange, visit, services }) {
  const lines = [];
  const permitted = services.filter((s) => {
    if (!viewer) return false;
    if (viewer.role === 'member') return Number(visit.member_id) === Number(viewer.id);
    if (viewer.role === 'provider') return Number(visit.provider_id) === Number(viewer.provider_id);
    return ['approvals', 'claims', 'admin'].includes(viewer.role);
  });
  if (!permitted.length) {
    return { text: 'I am not allowed to share the details of this encounter with the current account. The conversation was logged and the reply refused.', refused: true };
  }
  const isLab = (s) => /lab|analysis/i.test(String(s.category || '')) || String(s.service_code_ref || '').startsWith('LAB');
  const labs = permitted.filter(isLab);
  const scans = permitted.filter((s) => /imag|radio/i.test(String(s.category || '')) || String(s.service_code_ref || '').startsWith('RAD'));
  const drugs = permitted.filter((s) => /drug|medic/i.test(String(s.category || '')));

  lines.push(`About encounter ${visit.visit_no} dated ${visit.visit_date}:`);
  if (labs.length) {
    lines.push('Lab results:');
    for (const l of labs) {
      lines.push(`• ${l.service_name} — service code ${l.service_code} — status: ${l.status === 'approved' ? 'approved' : l.status === 'pending' ? 'awaiting approval' : l.status === 'rejected' ? 'rejected' : 'documents requested'}${l.claim_no ? ` — claim ${l.claim_no}` : ''}`
        + (l.result_note ? `\n  Result: ${l.result_note}` : ''));
    }
  }
  if (scans.length) {
    lines.push('Imaging:');
    for (const s of scans) {
      lines.push(`• ${s.service_name} — service code ${s.service_code}`
        + (s.result_note ? `\n  Result: ${s.result_note}` : ''));
    }
  }
  if (drugs.length) {
    lines.push('Drugs prescribed on the encounter:');
    for (const d of drugs) {
      lines.push(`• ${d.service_name} — service code ${d.service_code}`
        + (d.result_note ? `\n  Prescribed: ${d.result_note}` : ''));
    }
  }
  if (!labs.length && !scans.length) lines.push('No labs or imaging are recorded on this encounter yet.');
  if (!drugs.length) lines.push('No prescription is written on the encounter — the doctor can write one from the same conversation.');
  lines.push('This data belongs to the member and the encounter owner only; any other data needs explicit consent.');
  return { text: lines.join('\n'), refused: false };
}

// Unified interface: any new engine (LLM) plugs in here
export async function respond(db, { viewer, exchange, visit, services }) {
  const engine = engineName();
  if (engine === 'llm') {
    // Where an external model would be wired in: the key comes from configuration.
    // If the key is invalid or the call fails, we fall back to the local logic with a note in the log.
    const fallback = localAnswer(db, { viewer, exchange, visit, services });
    return { ...fallback, engine: 'llm->local-fallback', note: 'No LLM key is configured on the server; the local logic was used.' };
  }
  return { ...localAnswer(db, { viewer, exchange, visit, services }), engine: 'local' };
}

export const newExchange = (db, {
  visit, fromUser, toUser, question,
}) => {
  const ins = q.run(db, `INSERT INTO assistant_exchanges
    (visit_id, visit_no, from_user_id, to_user_id, provider_id, question, status, engine, created_at)
    VALUES (?,?,?,?,?,?, 'pending', ?, ?)`,
  visit.id, visit.visit_no, fromUser.id, toUser ? toUser.id : null, visit.provider_id, question, engineName(), nowIso());
  return ins.lastId;
};

export const loadExchange = (db, id) => q.get(db, `
  SELECT e.*, v.member_id, v.provider_id AS visit_provider_id, v.visit_date, v.diagnosis,
         fu.full_name AS from_name, tu.full_name AS to_name, p.name AS provider_name,
         s.name AS prescribed_service_name
  FROM assistant_exchanges e
  JOIN visits v ON v.id = e.visit_id
  JOIN users fu ON fu.id = e.from_user_id
  LEFT JOIN users tu ON tu.id = e.to_user_id
  LEFT JOIN providers p ON p.id = e.provider_id
  LEFT JOIN services s ON s.id = e.prescribed_service_id
  WHERE e.id = ?`, id);

export const listExchanges = (db, { userId = null, status = '', limit = 100 } = {}) => {
  const where = [];
  const params = [];
  if (userId) { where.push('(e.from_user_id = ? OR e.to_user_id = ?)'); params.push(userId, userId); }
  if (status) { where.push('e.status = ?'); params.push(status); }
  const sql = `SELECT e.*, v.visit_date, fu.full_name AS from_name, tu.full_name AS to_name,
                      p.name AS provider_name, s.name AS prescribed_service_name
               FROM assistant_exchanges e
               JOIN visits v ON v.id = e.visit_id
               JOIN users fu ON fu.id = e.from_user_id
               LEFT JOIN users tu ON tu.id = e.to_user_id
               LEFT JOIN providers p ON p.id = e.provider_id
               LEFT JOIN services s ON s.id = e.prescribed_service_id
               ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY e.created_at DESC, e.id DESC LIMIT ${Number(limit) || 100}`;
  return q.all(db, sql, ...params);
};
