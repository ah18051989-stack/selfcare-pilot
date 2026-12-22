import { msgFor } from '../i18n/index.js';
import express from 'express';
import { q, tx } from '../db/index.js';
import { requireAuth, setFlash } from '../lib/auth.js';
import { notify, notifyRole, notifyProvider, audit } from '../lib/notify.js';
import { nowIso } from '../lib/dates.js';
import { parseAmountToPiasters, computeClaim, formatEGP } from '../lib/money.js';
import { effectivePrice, providerScope, PROVIDER_TYPES } from '../lib/pricing.js';
import { DOC_TYPES } from './documents.js';
import { findApplicable, consumeAuth, createClaimForRequest } from '../lib/preauth.js';
import { text, id, HttpError } from '../lib/validate.js';
import { copayForClaim, adminFeeForClaim } from '../lib/claim-inputs.js';
import { requirePerm, can } from '../lib/perms.js';
import { decisionBrief, adviceText } from '../lib/decision.js';
import { claimPricingBrief, pricingAdviceText, providerBatchBrief, batchAdviceText } from '../lib/claims-advice.js';
import {
  dictionaryBrief, dictionaryText, serviceComparison, comparisonText,
  providerNetworkBrief, providerNetworkText,
} from '../lib/network-advice.js';
import { nextServiceCode } from '../lib/codes.js';
import {
  personaFor, providerUserFor as providerAccountFor, loadVisitByCode, loadExchange, listExchanges, newExchange, respond, engineName,
} from '../lib/assistant.js';
import { visitServices, addServiceToVisit } from '../lib/visit.js';

const SELF_TITLE = 'Your assistant';

const ar = (n) => Number(n || 0);

const roleUserFor = (db, role) => q.get(db,
  `SELECT u.* FROM users u WHERE u.role = ? AND u.active = 1 ORDER BY u.id LIMIT 1`, role);

export default function assistantRoutes(db) {
  const r = express.Router();
  r.use(requireAuth);

  const addMessage = (threadId, author, body, action = null) => {
    const ins = q.run(db, 'INSERT INTO assistant_messages (thread_id, author, body, action, created_at) VALUES (?,?,?,?,?)',
      threadId, author, body, action, nowIso());
    q.run(db, 'UPDATE assistant_threads SET updated_at = ? WHERE id = ?', nowIso(), threadId);
    return ins.lastId;
  };

  const selfThread = (user) => {
    let thread = q.get(db, `SELECT * FROM assistant_threads WHERE owner_user_id = ? AND kind = 'self' ORDER BY id LIMIT 1`, user.id);
    if (!thread) {
      const ins = q.run(db, `INSERT INTO assistant_threads (owner_user_id, kind, title, created_at, updated_at)
                             VALUES (?, 'self', ?, ?, ?)`, user.id, SELF_TITLE, nowIso(), nowIso());
      thread = q.get(db, 'SELECT * FROM assistant_threads WHERE id = ?', ins.lastId);
      addMessage(thread.id, 'assistant', greeting(user));
    }
    return thread;
  };

  const peerThread = (owner, peerUser, title) => {
    let thread = q.get(db, `SELECT * FROM assistant_threads WHERE owner_user_id = ? AND kind = 'peer' AND peer_user_id = ? ORDER BY id LIMIT 1`,
      owner.id, peerUser.id);
    if (!thread) {
      const ins = q.run(db, `INSERT INTO assistant_threads (owner_user_id, peer_user_id, kind, title, created_at, updated_at)
                             VALUES (?,?, 'peer', ?, ?, ?)`, owner.id, peerUser.id, title, nowIso(), nowIso());
      thread = q.get(db, 'SELECT * FROM assistant_threads WHERE id = ?', ins.lastId);
    }
    return thread;
  };

  const greeting = (user) => {
    if (user.role === 'member') {
      return 'Hello. I am your assistant: I can raise an approval request for you, book an appointment with a provider, explain the rules and documents, and send your question to the doctor\'s assistant. Type your request or use the quick actions below.';
    }
    if (user.role === 'provider') {
      return `Hello. I am the assistant for ${user.provider_name || 'the provider'}: I show you open requests and dues, and I deliver messages to members\' assistants.`;
    }
    if (user.role === 'approvals') {
      return 'Hello. I am your assistant: I show you open requests and their age, and the rules and required documents for any service.';
    }
    if (user.role === 'claims') {
      return 'Hello. I am your assistant: I show you claims that need pricing, dues and payments.';
    }
    return 'Hello. I am your assistant: I show you platform figures, the medical network, price lists and documents.';
  };

  // ===== Account summary =====
  const summaryFor = (user) => {
    if (user.role === 'member') {
      const s = q.get(db, `SELECT
          (SELECT COUNT(*) FROM approval_requests WHERE member_id = ? AND status IN ('pending','documents_requested')) AS open,
          (SELECT COUNT(*) FROM approval_requests WHERE member_id = ? AND status = 'approved') AS approved,
          (SELECT COUNT(*) FROM claims WHERE member_id = ?) AS claims,
          (SELECT COALESCE(SUM(patient_share_piasters), 0) FROM claims WHERE member_id = ?) AS share
        `, user.id, user.id, user.id, user.id);
      const appt = q.get(db, `SELECT a.*, p.name AS provider_name FROM appointments a JOIN providers p ON p.id = a.provider_id
                              WHERE a.member_id = ? AND a.status = 'booked' ORDER BY a.scheduled_at LIMIT 1`, user.id);
      const parts = [
        `You have ${ar(s.open)} open request(s), ${ar(s.approved)} approved, and ${ar(s.claims)} claim(s).`,
        `Your total share on claims is ${formatEGP(s.share)}.`,
      ];
      if (appt) parts.push(`Your next appointment: ${appt.provider_name} on ${appt.scheduled_at}.`);
      return parts.join(' ');
    }
    if (user.role === 'provider') {
      const scope = providerScope(db, user.provider_id);
      const m = scope.map(() => '?').join(',');
      const s = q.get(db, `SELECT
          (SELECT COUNT(*) FROM approval_requests WHERE provider_id IN (${m}) AND status IN ('pending','documents_requested')) AS open,
          (SELECT COUNT(*) FROM claims WHERE provider_id IN (${m}) AND status IN ('calculated','partially_paid')) AS open_claims,
          (SELECT COALESCE(SUM(net_payable_piasters - paid_piasters), 0) FROM claims WHERE provider_id IN (${m}) AND status IN ('calculated','partially_paid')) AS due,
          (SELECT COUNT(*) FROM appointments WHERE provider_id IN (${m}) AND status = 'booked') AS appts
        `, ...scope, ...scope, ...scope, ...scope);
      return `${ar(s.open)} open approval request(s), and ${ar(s.open_claims)} calculated claim(s) awaiting payment totalling ${formatEGP(s.due)}, and ${ar(s.appts)} booked appointment(s).`;
    }
    if (user.role === 'approvals') {
      const s = q.get(db, `SELECT
          (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open,
          (SELECT COUNT(*) FROM approval_requests WHERE status = 'approved') AS approved,
          (SELECT COUNT(*) FROM documents WHERE status = 'requested') AS docs`);
      return `You have ${ar(s.open)} request(s) needing a decision, ${ar(s.approved)} approved, and ${ar(s.docs)} document(s) requested from members.`;
    }
    if (user.role === 'claims') {
      const s = q.get(db, `SELECT
          (SELECT COUNT(*) FROM claims WHERE status = 'received') AS received,
          (SELECT COUNT(*) FROM claims WHERE status IN ('calculated','partially_paid')) AS open,
          (SELECT COALESCE(SUM(net_payable_piasters - paid_piasters), 0) FROM claims WHERE status IN ('calculated','partially_paid')) AS due`);
      return `${ar(s.received)} claim(s) awaiting pricing, and${ar(s.open)} claim(s) ready to pay totalling ${formatEGP(s.due)}.`;
    }
    const s = q.get(db, `SELECT
        (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open,
        (SELECT COUNT(*) FROM claims) AS claims,
        (SELECT COUNT(*) FROM providers WHERE active = 1) AS providers,
        (SELECT COALESCE(SUM(paid_piasters), 0) FROM claims) AS paid`);
    return `The platform has ${ar(s.open)} open request(s), ${ar(s.claims)} claim(s) and ${ar(s.providers)} provider(s), with ${formatEGP(s.paid)} paid out.`;
  };

  // ===== Rules and documents =====
  const rulesFor = (service, providerId) => {
    const price = providerId ? effectivePrice(db, providerId, service.id, service.contract_price_piasters).price : service.contract_price_piasters;
    const lines = [
      `«${service.name}» (${service.code}) — category ${service.category}.`,
      `Pre-approval: ${service.requires_preapproval ? 'Required' : 'Not required'}.`,
      `Contract price ${formatEGP(service.contract_price_piasters)}${providerId ? `, and the provider price ${formatEGP(price)}` : ''}.`,
      `Patient share ${(service.patient_share_bps / 100).toFixed(1)}%${service.patient_share_cap_piasters ? ` capped at ${formatEGP(service.patient_share_cap_piasters)}` : ''}, and admin fee ${(service.admin_fee_bps / 100).toFixed(1)}%.`,
      service.annual_limit_count ? `Annual limit ${service.annual_limit_count} time(s).` : 'No annual limit is set.',
    ];
    const docs = ['Treating doctor\'s report'];
    if (service.category === 'Imaging') docs.push('Previous imaging report', 'Recent labs');
    if (service.category === 'Labs') docs.push('Doctor\'s lab request');
    if (service.category === 'Surgery') docs.push('Anaesthesia report', 'Pre-operative tests');
    if (service.category === 'Drugs') docs.push('Signed and stamped prescription');
    if (service.category === 'Outpatient clinics' || service.category === 'Physiotherapy') docs.push('Prescription or doctor referral');
    lines.push(`Required documents: ${docs.join(', ')}.`);
    return lines.join(' ');
  };

  const SERVICE_KEYWORDS = [
    [/mri|imaging|scan/i, 'RAD-MRI'],
    [/lab|blood|cbc/i, 'LAB-CBC'],
    [/consult|clinic|appointment/i, 'CONSULT-01'],
    [/appendix|appendectomy|surg/i, 'SURG-APP'],
    [/drug|medic|prescription/i, 'DRUG-30'],
    [/physio|sessions/i, 'PHYSIO-06'],
  ];

  const findService = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return null;
    const direct = q.get(db, `SELECT * FROM services WHERE active = 1
      AND (code = ? COLLATE NOCASE OR name = ? OR name LIKE ?) ORDER BY id LIMIT 1`,
    s.toUpperCase(), s, `%${s}%`);
    if (direct) return direct;
    const all = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY id');
    const byName = all.find((x) => s.includes(x.name) || s.toUpperCase().includes(x.code));
    if (byName) return byName;
    for (const [re, code] of SERVICE_KEYWORDS) {
      if (re.test(s)) {
        const hit = all.find((x) => x.code === code);
        if (hit) return hit;
      }
    }
    return null;
  };

  const findProvider = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return null;
    return q.get(db, 'SELECT * FROM providers WHERE active = 1 AND (name LIKE ? OR specialty LIKE ?) ORDER BY id LIMIT 1', `%${s}%`, `%${s}%`);
  };

  // ===== Page =====
  r.get('/', (req, res) => {
    const user = req.user;
    const self = selfThread(user);
    const threads = q.all(db, `SELECT t.*, u.full_name AS peer_name, u.role AS peer_role, p.name AS peer_provider
                               FROM assistant_threads t
                               LEFT JOIN users u ON u.id = t.peer_user_id
                               LEFT JOIN providers p ON p.id = u.provider_id
                               WHERE t.owner_user_id = ?
                               ORDER BY CASE t.kind WHEN 'self' THEN 0 ELSE 1 END, t.updated_at DESC`, user.id);
    const wanted = Number(req.query.thread);
    const active = threads.find((t) => Number(t.id) === wanted) || threads[0];
    const messages = q.all(db, 'SELECT * FROM assistant_messages WHERE thread_id = ? ORDER BY id', active.id);

    const services = q.all(db, 'SELECT * FROM services WHERE active = 1 ORDER BY category, name');
    const providers = q.all(db, 'SELECT * FROM providers WHERE active = 1 ORDER BY name');

    // Who can be messaged: a member messages providers, a provider messages Claims or Approvals
    let peerTargets = [];
    if (user.role === 'member') {
      peerTargets = q.all(db, `SELECT u.id, u.full_name, p.name AS provider_name FROM users u
                               JOIN providers p ON p.id = u.provider_id
                               WHERE u.role = 'provider' AND u.active = 1 ORDER BY p.name`);
    } else if (user.role === 'provider') {
      peerTargets = q.all(db, `SELECT u.id, u.full_name, NULL AS provider_name FROM users u
                               WHERE u.role IN ('claims','approvals') AND u.active = 1 ORDER BY u.role`);
    }

    const myEntities = user.role === 'member'
      ? q.all(db, `SELECT ar.id, ar.request_no AS no, s.name AS service_name, p.name AS provider_name, ar.status
                   FROM approval_requests ar JOIN services s ON s.id = ar.service_id JOIN providers p ON p.id = ar.provider_id
                   WHERE ar.member_id = ? ORDER BY ar.created_at DESC LIMIT 20`, user.id)
      : [];

    const appointments = q.all(db, `SELECT a.*, p.name AS provider_name, s.name AS service_name
                                    FROM appointments a
                                    JOIN providers p ON p.id = a.provider_id
                                    LEFT JOIN services s ON s.id = a.service_id
                                    WHERE ${user.role === 'member' ? 'a.member_id = ?' : 'a.provider_id IN (' + providerScope(db, user.provider_id).map(() => '?').join(',') + ')'}
                                    ORDER BY a.scheduled_at DESC LIMIT 20`,
    ...(user.role === 'member' ? [user.id] : providerScope(db, user.provider_id)));

    const persona = personaFor(user);
    const exchanges = listExchanges(db, { userId: user.id, limit: 50 });
    const pendingForMe = exchanges.filter((e) => e.status === 'pending' && Number(e.to_user_id) === Number(user.id));
    const myVisits = user.role === 'member'
      ? q.all(db, `SELECT v.id, v.visit_no, v.visit_date, p.name AS provider_name, d.full_name AS doctor_name
                   FROM visits v JOIN providers p ON p.id = v.provider_id LEFT JOIN users d ON d.id = v.doctor_id
                   WHERE v.member_id = ? ORDER BY v.visit_date DESC, v.id DESC LIMIT 20`, user.id)
      : [];
    const drugServices = q.all(db, "SELECT id, name, code FROM services WHERE active = 1 AND category LIKE '%Drugs%' ORDER BY name");
    // Approvals assistant: open requests a decision can be suggested for
    const openRequests = ['approvals', 'admin'].includes(user.role)
      ? q.all(db, `SELECT ar.id, ar.request_no, ar.status, ar.estimated_amount_piasters,
                          s.name AS service_name, m.full_name AS member_name
                   FROM approval_requests ar
                   JOIN services s ON s.id = ar.service_id
                   JOIN users m ON m.id = ar.member_id
                   WHERE ar.status IN ('pending','documents_requested')
                   ORDER BY ar.created_at DESC, ar.id DESC LIMIT 50`)
      : [];

    // Claims assistant: claims needing pricing plus providers with dues
    const pricingClaims = ['claims', 'admin'].includes(user.role)
      ? q.all(db, `SELECT c.id, c.claim_no, c.status, s.name AS service_name, p.name AS provider_name
                   FROM claims c JOIN services s ON s.id = c.service_id JOIN providers p ON p.id = c.provider_id
                   WHERE c.status IN ('received','calculated')
                   ORDER BY CASE c.status WHEN 'received' THEN 0 ELSE 1 END, c.created_at DESC, c.id DESC LIMIT 40`)
      : [];
    const batchProviders = ['claims', 'admin'].includes(user.role)
      ? q.all(db, `SELECT p.id, p.name,
                     (SELECT COUNT(*) FROM claims c WHERE c.provider_id = p.id
                       AND c.status IN ('calculated','partially_paid') AND c.net_payable_piasters > c.paid_piasters) AS ready
                   FROM providers p WHERE p.active = 1
                   ORDER BY ready DESC, p.name`)
      : [];
    // Network assistant: the dictionary and price comparison
    const networkServices = can(user, 'network', 'view')
      ? q.all(db, 'SELECT id, code, name, category FROM services WHERE active = 1 ORDER BY category, name') : [];
    const networkProviders = can(user, 'network', 'view')
      ? q.all(db, 'SELECT id, name, type FROM providers WHERE active = 1 ORDER BY name') : [];
    const dictionary = can(user, 'catalog', 'view') ? dictionaryBrief(db) : null;

    res.render('assistant/index', {
      title: 'Your assistant',
      threads, active, messages, services, providers, peerTargets, myEntities, appointments,
      PROVIDER_TYPES, DOC_TYPES, persona, exchanges, pendingForMe, myVisits, drugServices, openRequests,
      pricingClaims, batchProviders,
      networkServices, networkProviders, dictionary,
      assistantEngine: engineName(),
    });
  });

  // ===== Chat message =====
  r.post('/message', (req, res) => {
    const user = req.user;
    const body = String(req.body.body || '').trim().slice(0, 600);
    if (!body) throw new HttpError(400, 'Write a message first.');
    const threadId = Number(req.body.thread_id) || selfThread(user).id;
    const thread = q.get(db, 'SELECT * FROM assistant_threads WHERE id = ? AND owner_user_id = ?', threadId, user.id);
    if (!thread) throw new HttpError(404, 'Conversation not found.');

    addMessage(thread.id, 'user', body);

    if (thread.kind === 'peer') {
      // The message reaches the other party\'s assistant, and that assistant replies
      const peerUser = q.get(db, 'SELECT * FROM users WHERE id = ?', thread.peer_user_id);
      if (peerUser) {
        const mirror = peerThread(peerUser, user, `Conversation with the assistant of ${user.full_name}`);
        addMessage(mirror.id, 'peer', body);
      }
      const reply = `Your message was delivered to the assistant of ${peerUser ? peerUser.full_name : 'the other party'}. The reply will appear here.`;
      addMessage(thread.id, 'assistant', reply);
      setFlash(db, req, 'Message sent.');
      return res.redirect(303, `/assistant?thread=${thread.id}`);
    }

    const lower = body.toLowerCase();
    let reply;
    let action = null;

    // ===== Approvals assistant: suggest a decision on a request by number =====
    const requestCode = (body.match(/REQ-\d{4}-\d{4}/i) || [])[0];
    const claimCode = (body.match(/CLM-\d{4}-\d{4}/i) || [])[0];
    const isDecider = ['approvals', 'admin'].includes(user.role);
    const isPricer = ['claims', 'admin'].includes(user.role);
    if (isDecider && requestCode) {
      const hit = q.get(db, 'SELECT id FROM approval_requests WHERE request_no = ? COLLATE NOCASE', requestCode.toUpperCase());
      if (!hit) {
        reply = `There is no request with number ${requestCode}. Type "open requests" and I will list the right numbers.`;
        action = 'advice_missing';
      } else {
        reply = adviceText(decisionBrief(db, hit.id));
        action = 'advice';
      }
    } else if (isDecider && /(open requests|requests needing a decision|needs a decision)/.test(body)) {
      const open = q.all(db, `SELECT ar.request_no, s.name AS service_name, m.full_name AS member_name
                             FROM approval_requests ar
                             JOIN services s ON s.id = ar.service_id
                             JOIN users m ON m.id = ar.member_id
                             WHERE ar.status IN ('pending','documents_requested')
                             ORDER BY ar.created_at DESC LIMIT 20`);
      reply = open.length
        ? `You have ${open.length} open request(s):\n${open.map((r, i) => `${i + 1}) ${r.request_no} — ${r.service_name} — ${r.member_name}`).join('\n')}\nType a request number (such as ${open[0].request_no}) and I will suggest a decision with the reasons.`
        : 'No open requests right now.';
      action = 'open_requests';
    } else if (isPricer && claimCode) {
      // ===== Claims assistant: suggest claim pricing by code =====
      const hit = q.get(db, 'SELECT id FROM claims WHERE claim_no = ? COLLATE NOCASE', claimCode.toUpperCase());
      if (!hit) {
        reply = `There is no claim with code ${claimCode}. Type "claims needing pricing" and I will list the right codes.`;
        action = 'pricing_missing';
      } else {
        reply = pricingAdviceText(claimPricingBrief(db, hit.id));
        action = 'pricing_advice';
      }
    } else if (isPricer && /(batch payment|prepare a batch|dues)/.test(body)) {
      const provs = q.all(db, `SELECT p.name,
          (SELECT COUNT(*) FROM claims c WHERE c.provider_id = p.id
            AND c.status IN ('calculated','partially_paid') AND c.net_payable_piasters > c.paid_piasters) AS ready,
          (SELECT COALESCE(SUM(c.net_payable_piasters - c.paid_piasters), 0) FROM claims c WHERE c.provider_id = p.id
            AND c.status IN ('calculated','partially_paid') AND c.net_payable_piasters > c.paid_piasters) AS due
        FROM providers p WHERE p.active = 1 ORDER BY ready DESC, p.name`).filter((p) => p.ready > 0);
      reply = provs.length
        ? `Providers with dues ready to pay:\n${provs.map((p, i) => `${i + 1}) ${p.name} — ${p.ready} claim(s) totalling ${formatEGP(p.due)}`).join('\n')}\nChoose a provider from the "Prepare a batch payment" card below and I will show who is ready, who is excluded and why.`
        : 'No claims are ready to pay right now — everything is awaiting pricing, paid, or rejected.';
      action = 'batch_help';
    } else if (isPricer && /(needs pricing|pricing)/.test(body)) {
      const list = q.all(db, `SELECT c.claim_no, s.name AS service_name, p.name AS provider_name
                             FROM claims c JOIN services s ON s.id = c.service_id JOIN providers p ON p.id = c.provider_id
                             WHERE c.status = 'received' ORDER BY c.created_at DESC LIMIT 20`);
      reply = list.length
        ? `You have ${list.length} claim(s) awaiting pricing:\n${list.map((c, i) => `${i + 1}) ${c.claim_no} — ${c.service_name} — ${c.provider_name}`).join('\n')}\nType a claim code and I will suggest the pricing with the numbers and sources.`
        : 'No claims are awaiting pricing.';
      action = 'pricing_help';
    } else if (can(user, 'catalog', 'view') && /(dictionary|catalog)/.test(body)) {
      // ===== Network assistant: service dictionary =====
      reply = dictionaryText(dictionaryBrief(db));
      action = 'dictionary';
    } else if (can(user, 'network', 'view') && /\b[A-Z]{2,10}-\d{1,3}\b/i.test(body)) {
      // ===== Network assistant: compare service prices by code =====
      const codeHit = body.match(/\b[A-Z]{2,10}-\d{1,3}\b/i)[0].toUpperCase();
      const svc = q.get(db, 'SELECT id FROM services WHERE code = ? COLLATE NOCASE', codeHit);
      reply = svc
        ? comparisonText(serviceComparison(db, svc.id))
        : `There is no service with code ${codeHit} in the catalog.`;
      action = svc ? 'price_compare' : 'price_missing';
    } else if (can(user, 'network', 'view') && /(compare|comparison|prices|price)/.test(body)) {
      const prov = findProvider(body);
      reply = prov
        ? providerNetworkText(providerNetworkBrief(db, prov.id))
        : 'Type a service code (such as RAD-MRI) and I will compare its prices across providers, or a provider name and I will review its prices against the network.';
      action = prov ? 'provider_network' : 'network_help';
    } else if (/(rules|document|schedule|share|cap)/.test(body)) {
      const service = findService(body) || q.get(db, 'SELECT * FROM services WHERE active = 1 ORDER BY id LIMIT 1');
      reply = `Here are the service rules and required documents: ${rulesFor(service, user.role === 'member' ? null : null)}`;
      action = 'rules';
    } else if (/(appointment|book|booking)/.test(body)) {
      reply = user.role === 'member'
        ? 'I can book an appointment for you. Use "Book an appointment" below, choose the provider and date, and I will record it and notify the provider.'
        : 'Booking appointments is available to member accounts.';
      action = 'appointment_help';
    } else if (/(send|results)/.test(body) && user.role === 'member') {
      reply = 'To send your results to the doctor\'s assistant, use "Send to the provider\'s assistant" below and choose the request and provider.';
      action = 'send_help';
    } else if (/(request|approval)/.test(body) && user.role === 'member') {
      const service = findService(body);
      const provider = findProvider(body);
      const amount = (body.match(/(\d[\d,\.]*)/) || [])[1];
      if (service && provider && amount) {
        const created = createRequest(user, service, provider, amount, `Request from the account assistant: ${body}`);
        reply = created.message;
        action = 'request.created';
      } else {
        const missing = [];
        if (!service) missing.push('Service');
        if (!provider) missing.push('Provider');
        if (!amount) missing.push('Estimated amount');
        reply = `I can raise the approval request, but these are missing: ${missing.join(', ')}. Use "New approval request" below and fill in the details; I will send the request and tell you the required documents.`;
        action = 'request_help';
      }
    } else if (/(summary|my account|figures|status)/.test(body)) {
      reply = summaryFor(user);
      action = 'summary';
    } else {
      reply = `${summaryFor(user)} Type "summary" for figures, "rules" for service rules and documents, or use the quick actions below.`;
      action = 'summary';
    }

    addMessage(thread.id, 'assistant', reply, action);
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', action, thread.id);
    audit(db, user.id, 'assistant.message', 'assistant_thread', thread.id, { action });
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Create an approval request from the assistant =====
  const createRequest = (user, service, provider, amountRaw, recommendation) => {
    const amount = parseAmountToPiasters(amountRaw);
    if (!amount) throw new HttpError(400, 'The estimated amount is not valid.');
    const price = effectivePrice(db, provider.id, service.id, service.contract_price_piasters);
    const copayBps = copayForClaim(db, user.id, service.category);
    const fee = adminFeeForClaim(db, provider.id, service.admin_fee_bps);
    const estimate = computeClaim({
      invoicePiasters: amount,
      contractPricePiasters: price.price,
      patientShareBps: copayBps,
      patientShareCapPiasters: service.patient_share_cap_piasters,
      adminFeeBps: fee.bps,
      adminFeeBase: fee.base,
    });
    const preAuth = findApplicable(db, {
      memberId: user.id, serviceId: service.id, providerId: provider.id, amountPiasters: amount,
    });
    const created = tx(db, () => {
      const placeholder = 'TMP-' + Date.now();
      const now = nowIso();
      const ins = q.run(db, `INSERT INTO approval_requests
        (request_no, member_id, service_id, provider_id, medical_recommendation,
         estimated_amount_piasters, unit_price_piasters, patient_share_estimate_piasters, status,
         decided_at, decision_reason, pre_auth_id, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      placeholder, user.id, service.id, provider.id, recommendation,
      amount, price.price, estimate.patientShare,
      preAuth ? 'approved' : 'pending',
      preAuth ? now : null,
      preAuth ? `Active pre-approval no. ${preAuth.auth_no}.` : null,
      preAuth ? preAuth.id : null, now, now);
      const no = `REQ-${new Date().getFullYear()}-${String(ins.lastId).padStart(4, '0')}`;
      q.run(db, 'UPDATE approval_requests SET request_no = ?, service_code = ? WHERE id = ?', no, nextServiceCode(db), ins.lastId);
      audit(db, user.id, 'request.created', 'approval_request', ins.lastId,
        { request_no: no, viaAssistant: true, preAuth: preAuth ? preAuth.auth_no : null });
      let claimNo = null;
      if (preAuth) {
        consumeAuth(db, preAuth, amount);
        const claim = createClaimForRequest(db, {
          requestId: ins.lastId, memberId: user.id, providerId: provider.id, serviceId: service.id, unitPrice: price.price,
          userId: user.id,
        });
        claimNo = claim.claimNo;
        notifyRole(db, 'claims', {
          title: 'New claim from a pre-approval',
          body: `Claim ${claimNo} from request ${no} — ${service.name} / ${provider.name}.`,
          link: `/claims/${claim.id}`,
        });
      } else {
        notifyRole(db, 'approvals', {
          title: 'New approval request',
          body: `${user.full_name} submitted request ${no} — ${service.name} at ${provider.name} (via the assistant).`,
          link: `/approvals/${ins.lastId}`,
        });
      }
      notifyProvider(db, provider.id, {
        title: preAuth ? `Request approved under pre-approval ${no}` : 'New approval request for the provider',
        body: preAuth
          ? `Request ${no} — ${service.name} for member ${user.full_name} approved under pre-approval ${preAuth.auth_no}.`
          : `Request ${no} — ${service.name} for member ${user.full_name}.`,
        link: `/portal/requests/${ins.lastId}`,
      });
      return { id: ins.lastId, no, claimNo };
    });
    return {
      id: created.id,
      no: created.no,
      message: `Created request ${created.no}: ${service.name} at ${provider.name} with an estimated amount of ${formatEGP(amount)}. `
        + `Provider price ${formatEGP(price.price)}, and your estimated share ${formatEGP(estimate.patientShare)}. `
        + (preAuth
          ? `The request was covered by pre-approval ${preAuth.auth_no} and claim ${created.claimNo} was created without waiting for review. `
          : `${rulesFor(service, provider.id)} The request was sent to Approvals. `),
    };
  };

  r.post('/actions/request', requirePerm('requests', 'create'), (req, res) => {
    const user = req.user;
    if (user.role !== 'member') throw new HttpError(403, 'Creating requests is available to member accounts.');
    const service = q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', id(req.body.service_id, { field: 'Service' }));
    if (!service) throw new HttpError(404, 'Service not found.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ? AND active = 1', id(req.body.provider_id, { field: 'Provider' }));
    if (!provider) throw new HttpError(404, 'Provider not found.');
    const recommendation = text(req.body.recommendation, { field: 'Medical recommendation', max: 1000, min: 5 });
    const thread = selfThread(user);
    const result = createRequest(user, service, provider, req.body.amount, recommendation);
    addMessage(thread.id, 'user', `Create an approval request: ${service.name} at ${provider.name} for ${req.body.amount}.`);
    addMessage(thread.id, 'assistant', result.message, 'request.created');
    setFlash(db, req, msgFor(req)('Request {no} created and sent to Approvals.', { no: result.no || '' }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Book an appointment =====
  r.post('/actions/appointment', requirePerm('requests', 'create'), (req, res) => {
    const user = req.user;
    if (user.role !== 'member') throw new HttpError(403, 'Booking appointments is available to member accounts.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ? AND active = 1', id(req.body.provider_id, { field: 'Provider' }));
    if (!provider) throw new HttpError(404, 'Provider not found.');
    const serviceId = req.body.service_id ? id(req.body.service_id, { field: 'Service' }) : null;
    const service = serviceId ? q.get(db, 'SELECT * FROM services WHERE id = ?', serviceId) : null;
    const date = text(req.body.date, { field: 'Date', max: 20 });
    const time = text(req.body.time, { field: 'Time', max: 10 });
    const scheduledAt = `${date} ${time}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      throw new HttpError(400, 'The date and time are not valid.');
    }
    const note = String(req.body.note || '').trim().slice(0, 300) || null;
    const thread = selfThread(user);
    const ins = q.run(db, `INSERT INTO appointments (member_id, provider_id, service_id, scheduled_at, status, note, created_by, created_at)
                           VALUES (?,?,?,?, 'booked', ?, ?, ?)`,
    user.id, provider.id, serviceId, scheduledAt, note, user.id, nowIso());
    audit(db, user.id, 'appointment.created', 'appointment', ins.lastId, { providerId: provider.id, scheduledAt });
    notifyProvider(db, provider.id, {
      title: 'New appointment',
      body: `${user.full_name} booked an appointment ${scheduledAt}${service ? ' — ' + service.name : ''}.`,
      link: '/portal/requests',
    });
    notify(db, user.id, {
      title: 'Appointment booked',
      body: `${provider.name} — ${scheduledAt}${service ? ' — ' + service.name : ''}.`,
      link: '/member',
    });
    addMessage(thread.id, 'user', `Book me an appointment at ${provider.name} on ${scheduledAt}.`);
    addMessage(thread.id, 'assistant',
      `Appointment booked at ${provider.name} on ${scheduledAt}${service ? ' — ' + service.name : ''}. The provider was notified, and the appointment appears on your account and in the provider portal.`,
      'appointment.created');
    setFlash(db, req, msgFor(req)('Appointment booked at {provider}, {when}.', { provider: provider.name, when: scheduledAt }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Approvals assistant: suggest a decision on a request =====
  r.post('/actions/advise', requirePerm('requests', 'view'), (req, res) => {
    const user = req.user;
    if (!['approvals', 'admin'].includes(user.role)) throw new HttpError(403, 'Suggesting a decision is available to the Approvals account.');
    const rid = id(req.body.request_id, { field: 'Request' });
    const brief = decisionBrief(db, rid);
    if (!brief) throw new HttpError(404, 'Request not found.');
    const thread = selfThread(user);
    addMessage(thread.id, 'user', `Suggest a decision on request ${brief.request.request_no}.`);
    addMessage(thread.id, 'assistant', adviceText(brief), 'advice');
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', 'advice', thread.id);
    audit(db, user.id, 'assistant.advice', 'approval_request', rid, { verdict: brief.advice.verdict });
    setFlash(db, req, msgFor(req)('Suggestion ready for request {no}, {label}.', { no: brief.request.request_no, label: brief.advice.label }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Claims assistant: suggest claim pricing =====
  r.post('/actions/price-advise', requirePerm('claims', 'view'), (req, res) => {
    const user = req.user;
    if (!['claims', 'admin'].includes(user.role)) throw new HttpError(403, 'Suggesting pricing is available to the Claims account.');
    const cid = id(req.body.claim_id, { field: 'Claim' });
    const brief = claimPricingBrief(db, cid);
    if (!brief) throw new HttpError(404, 'Claim not found.');
    const thread = selfThread(user);
    addMessage(thread.id, 'user', `Suggest pricing for claim ${brief.claim.claim_no}.`);
    addMessage(thread.id, 'assistant', pricingAdviceText(brief), 'pricing_advice');
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', 'pricing_advice', thread.id);
    audit(db, user.id, 'assistant.pricing_advice', 'claim', cid, { verdict: brief.advice.verdict });
    setFlash(db, req, msgFor(req)('Suggestion ready for claim {no}, {label}.', { no: brief.claim.claim_no, label: brief.advice.label }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Claims assistant: prepare a batch payment =====
  r.post('/actions/batch-advise', requirePerm('claims', 'view'), (req, res) => {
    const user = req.user;
    if (!['claims', 'admin'].includes(user.role)) throw new HttpError(403, 'Preparing a batch is available to the Claims account.');
    const providerId = id(req.body.provider_id, { field: 'Provider' });
    const brief = providerBatchBrief(db, providerId);
    if (!brief) throw new HttpError(404, 'Provider not found.');
    const thread = selfThread(user);
    addMessage(thread.id, 'user', `Prepare a batch payment for ${brief.provider.name}.`);
    addMessage(thread.id, 'assistant', batchAdviceText(brief), 'batch_advice');
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', 'batch_advice', thread.id);
    audit(db, user.id, 'assistant.batch_advice', 'provider', providerId, { ready: brief.ready.length, total: brief.total });
    setFlash(db, req, msgFor(req)('Batch list ready for {provider}, {count} claim(s).', { provider: brief.provider.name, count: brief.ready.length }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Network assistant: audit the service dictionary =====
  r.post('/actions/dictionary-advise', requirePerm('catalog', 'view'), (req, res) => {
    const user = req.user;
    const brief = dictionaryBrief(db);
    const thread = selfThread(user);
    addMessage(thread.id, 'user', 'Audit the service dictionary.');
    addMessage(thread.id, 'assistant', dictionaryText(brief), 'dictionary');
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', 'dictionary', thread.id);
    audit(db, user.id, 'assistant.dictionary', 'service', null, { issues: brief.issues.length });
    setFlash(db, req, msgFor(req)('Dictionary audit ready, {count} finding(s).', { count: brief.issues.length }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Network assistant: compare service prices =====
  r.post('/actions/price-compare', requirePerm('network', 'view'), (req, res) => {
    const user = req.user;
    const serviceId = id(req.body.service_id, { field: 'Service' });
    const brief = serviceComparison(db, serviceId);
    if (!brief) throw new HttpError(404, 'Service not found.');
    const providerId = req.body.provider_id ? id(req.body.provider_id, { field: 'Provider' }) : null;
    const thread = selfThread(user);
    addMessage(thread.id, 'user', `Compare prices for "${brief.service.name}" across providers.`);
    addMessage(thread.id, 'assistant', comparisonText(brief, providerId), 'price_compare');
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', 'price_compare', thread.id);
    audit(db, user.id, 'assistant.price_compare', 'service', serviceId, { spread: brief.spread });
    setFlash(db, req, msgFor(req)('Comparison for "{service}" ready.', { service: brief.service.name }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Network assistant: review a provider\'s prices =====
  r.post('/actions/provider-network', requirePerm('network', 'view'), (req, res) => {
    const user = req.user;
    const providerId = id(req.body.provider_id, { field: 'Provider' });
    const brief = providerNetworkBrief(db, providerId);
    if (!brief) throw new HttpError(404, 'Provider not found.');
    const thread = selfThread(user);
    addMessage(thread.id, 'user', `Review ${brief.provider.name} prices against the network.`);
    addMessage(thread.id, 'assistant', providerNetworkText(brief), 'provider_network');
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', 'provider_network', thread.id);
    audit(db, user.id, 'assistant.provider_network', 'provider', providerId, { gaps: brief.gaps.length });
    setFlash(db, req, msgFor(req)('Price review for {provider} ready.', { provider: brief.provider.name }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Send to another account\'s assistant =====
  // Who an account can message from the assistant: a member messages providers, a provider messages the internal team (the same rules as the screen)
  const peerAllowed = (sender, peer) => {
    if (!peer || !peer.active) return false;
    if (Number(peer.id) === Number(sender.id)) return false;
    if (sender.role === 'member') return peer.role === 'provider' && Boolean(peer.provider_id);
    if (sender.role === 'provider') return ['claims', 'approvals'].includes(peer.role);
    return false;
  };

  r.post('/actions/send', (req, res) => {
    const user = req.user;
    const peerId = id(req.body.peer_user_id, { field: 'Account assistant' });
    const peerUser = q.get(db, 'SELECT u.*, p.name AS provider_name FROM users u LEFT JOIN providers p ON p.id = u.provider_id WHERE u.id = ?', peerId);
    if (!peerUser) throw new HttpError(404, 'The other party\'s account was not found.');
    if (!peerAllowed(user, peerUser)) {
      throw new HttpError(403, 'You cannot message this account. A member messages providers, and a provider messages the internal team.');
    }
    const body = text(req.body.body, { field: 'Message', max: 600, min: 3 });
    const entityId = req.body.entity_id ? Number(req.body.entity_id) : null;

    let extra = '';
    if (user.role === 'member' && entityId) {
      const entity = q.get(db, `SELECT ar.*, s.name AS service_name FROM approval_requests ar
                                JOIN services s ON s.id = ar.service_id
                                WHERE ar.id = ? AND ar.member_id = ?`, entityId, user.id);
      if (!entity) throw new HttpError(404, 'Request not found.');
      const docs = q.all(db, `SELECT title, status FROM documents WHERE entity_type = 'request' AND entity_id = ?`, entityId);
      const accepted = docs.filter((d) => d.status === 'accepted' || d.status === 'received').map((d) => d.title);
      extra = ` regarding request ${entity.request_no} (${entity.service_name})`
        + (accepted.length ? ` — attached results: ${accepted.join(', ')}.` : ' — no documents uploaded yet.');
    }

    const thread = peerThread(user, peerUser, `Conversation with the assistant of ${peerUser.full_name}`);
    const mirror = peerThread(peerUser, user, `Conversation with the assistant of ${user.full_name}`);
    const full = `${body}${extra}`;
    addMessage(thread.id, 'user', body);
    addMessage(thread.id, 'peer', full);
    addMessage(mirror.id, 'peer', full);
    // Automatic reply from the other party\'s assistant
    const autoReply = peerUser.role === 'provider'
      ? `Received ${user.full_name}'s message.${extra} It will be reviewed with the request file, and any update will reach you here and on your account.`
      : `Received ${user.full_name}'s message; the relevant team will review it.`;
    addMessage(mirror.id, 'assistant', autoReply);
    addMessage(thread.id, 'assistant', autoReply);

    notify(db, peerUser.id, {
      title: 'Message from an account assistant',
      body: `${user.full_name}: ${body.slice(0, 120)}`,
      link: `/assistant?thread=${mirror.id}`,
    });
    audit(db, user.id, 'assistant.peer_message', 'assistant_thread', thread.id, { peerId: peerUser.id });
    setFlash(db, req, msgFor(req)('Message sent to the assistant of {name}.', { name: peerUser.full_name }));
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== Per-account assistant: asking the doctor\'s assistant about an encounter, the permitted reply, and the prescription =====
  const visitFor = (db, ex) => q.get(db, 'SELECT * FROM visits WHERE id = ?', ex.visit_id);

  r.post('/ask-results', (req, res) => {
    const user = req.user;
    if (user.role !== 'member') return res.status(403).render('error', { title: 'Not allowed', message: 'This account is not a member.' });
    const visit = loadVisitByCode(db, req.body.visit_code);
    if (!visit || Number(visit.member_id) !== Number(user.id)) {
      setFlash(db, req, 'The encounter code is wrong or does not belong to you.', 'error');
      return res.redirect(303, '/assistant');
    }
    const question = text(req.body.question, { field: 'Question', min: 3, max: 600 });
    const doctorUser = visit.doctor_id
      ? q.get(db, 'SELECT * FROM users WHERE id = ?', visit.doctor_id)
      : providerAccountFor(db, visit.provider_id);
    const id2 = newExchange(db, { visit, fromUser: user, toUser: doctorUser, question });
    const peerName = doctorUser ? doctorUser.full_name : 'Provider';
    const thread = peerThread(user, doctorUser || user, `Conversation with the assistant of ${peerName}`);
    addMessage(thread.id, 'user', question);
    addMessage(thread.id, 'assistant', `Your question about encounter ${visit.visit_no} reached ${peerName}'s assistant. It will reply with the encounter data it is allowed to share.`);
    if (doctorUser) {
      const mirror = peerThread(doctorUser, user, `Conversation with the assistant of ${user.full_name}`);
      addMessage(mirror.id, 'peer', `${user.full_name}'s assistant asks about the results of encounter ${visit.visit_no}: ${question}`);
      notify(db, doctorUser.id, {
        title: 'Question from a member\'s assistant',
        body: `${user.full_name} — encounter ${visit.visit_no}: ${question.slice(0, 100)}`,
        link: '/assistant#assistant-inbox',
      });
    }
    audit(db, user.id, 'assistant.exchange_opened', 'assistant_exchange', id2, { visit_no: visit.visit_no, to: doctorUser ? doctorUser.id : null });
    setFlash(db, req, msgFor(req)('Question sent to the assistant of {name}. The reply appears on the same page.', { name: peerName }));
    res.redirect(303, '/assistant#assistant-inbox');
  });

  r.post('/exchanges/:id/answer', async (req, res, next) => {
    try {
      const ex = loadExchange(db, id(req.params.id));
      if (!ex) throw new HttpError(404, 'Conversation not found.');
      const user = req.user;
      const allowed = Number(ex.to_user_id) === Number(user.id)
        || (user.role === 'provider' && Number(ex.visit_provider_id) === Number(user.provider_id))
        || user.role === 'admin';
      if (!allowed) {
        setFlash(db, req, 'This conversation is not on your account.', 'error');
        return res.redirect(303, '/assistant');
      }
      const visit = visitFor(db, ex);
      const services = visitServices(db, ex.visit_id);
      const out = await respond(db, { viewer: user, exchange: ex, visit, services });
      const status = out.refused ? 'refused' : 'answered';
      q.run(db, 'UPDATE assistant_exchanges SET response_text = ?, status = ?, engine = ?, answered_at = ? WHERE id = ?',
        out.text, status, out.engine || engineName(), nowIso(), ex.id);
      const member = q.get(db, 'SELECT * FROM users WHERE id = ?', ex.from_user_id);
      const threadM = peerThread(member, user, `Conversation with the assistant of ${user.full_name}`);
      const threadD = peerThread(user, member, `Conversation with the assistant of ${member.full_name}`);
      addMessage(threadD.id, 'assistant', out.text);
      addMessage(threadM.id, 'peer', out.text);
      notify(db, member.id, {
        title: `${user.full_name}'s assistant replied about your encounter ${ex.visit_no}`,
        body: out.refused ? 'The reply was refused for insufficient permission.' : out.text.slice(0, 140),
        link: '/assistant#assistant-inbox',
      });
      audit(db, user.id, 'assistant.exchange_answered', 'assistant_exchange', ex.id, { status, engine: out.engine || engineName() });
      setFlash(db, req, out.refused ? 'Replying to this encounter is not allowed.' : 'The member was answered with the permitted data.');
      res.redirect(303, '/assistant#assistant-inbox');
    } catch (err) { next(err); }
  });

  r.post('/exchanges/:id/prescribe', (req, res) => {
    const ex = loadExchange(db, id(req.params.id));
    if (!ex) throw new HttpError(404, 'Conversation not found.');
    const user = req.user;
    const allowed = Number(ex.to_user_id) === Number(user.id)
      || (user.role === 'provider' && Number(ex.visit_provider_id) === Number(user.provider_id));
    if (!allowed) {
      setFlash(db, req, 'You cannot write a prescription on this encounter.', 'error');
      return res.redirect(303, '/assistant');
    }
    const drugNote = text(req.body.drug_note, { field: 'Prescription', min: 3, max: 500 });
    const visit = visitFor(db, ex);
    const service = req.body.service_id
      ? q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', id(req.body.service_id))
      : q.get(db, "SELECT * FROM services WHERE code = 'DRUG-30' AND active = 1");
    if (!service) {
      setFlash(db, req, 'Select a valid drug service.', 'error');
      return res.redirect(303, '/assistant#assistant-inbox');
    }
    const added = addServiceToVisit(db, {
      visit, service, providerId: visit.provider_id, userId: user.id,
      note: `Prescription from the assistant conversation: ${drugNote}`, source: 'assistant',
    });
    q.run(db, 'UPDATE assistant_exchanges SET drug_note = ?, prescribed_service_id = ?, status = CASE WHEN status = \'pending\' THEN \'answered\' ELSE status END WHERE id = ?',
      drugNote, service.id, ex.id);
    const member = q.get(db, 'SELECT * FROM users WHERE id = ?', ex.from_user_id);
    const threadM = peerThread(member, user, `Conversation with the assistant of ${user.full_name}`);
    addMessage(threadM.id, 'peer', `The doctor wrote a prescription on encounter ${ex.visit_no}: ${drugNote} — service code ${added.serviceCode}.`);
    const threadD = peerThread(user, member, `Conversation with the assistant of ${member.full_name}`);
    addMessage(threadD.id, 'assistant', `The prescription was written and added to encounter ${ex.visit_no} with code ${added.serviceCode}.`);
    audit(db, user.id, 'assistant.prescription_written', 'assistant_exchange', ex.id, { visit_no: ex.visit_no, serviceCode: added.serviceCode });
    setFlash(db, req, msgFor(req)('Prescription written on encounter {visit}, service code {code}.', { visit: ex.visit_no, code: added.serviceCode }));
    res.redirect(303, '/assistant#assistant-inbox');
  });

  return r;
}
