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
import { nextServiceCode } from '../lib/codes.js';

const SELF_TITLE = 'مساعدك';

const ar = (n) => Number(n || 0);

// أول حساب مرتبط بمقدم خدمة (عشان نبعت لمساعد الطبيب/المستشفى)
const providerUserFor = (db, providerId) => q.get(db,
  `SELECT u.* FROM users u WHERE u.provider_id = ? AND u.role = 'provider' AND u.active = 1 ORDER BY u.id LIMIT 1`, providerId);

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
      return 'أهلاً بيك. أنا مساعدك: أقدر أعملك طلب موافقة، أحجزلك موعد عند مقدم الخدمة، أقولك القواعد والمستندات المطلوبة، وأبعت نتائجك لمساعد الدكتور. اكتب طلبك أو استخدم الأفعال السريعة تحت.';
    }
    if (user.role === 'provider') {
      return `أهلاً بيك. أنا مساعد حساب ${user.provider_name || 'مقدم الخدمة'}: أقولك الطلبات المفتوحة والمستحقات، وأوصّلك برسائل مساعدي حسابات المشتركين.`;
    }
    if (user.role === 'approvals') {
      return 'أهلاً بيك. أنا مساعدك: أقولك الطلبات المفتوحة وأقدمها، والقواعد والمستندات المطلوبة لأي خدمة.';
    }
    if (user.role === 'claims') {
      return 'أهلاً بيك. أنا مساعدك: أقولك المطالبات اللي محتاجة تسعير، والمستحقات والسداد.';
    }
    return 'أهلاً بيك. أنا مساعدك: أقولك أرقام المنصة والشبكة الطبية وقوائم الأسعار والوثائق المطلوبة.';
  };

  // ===== ملخص الحساب =====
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
        `عندك ${ar(s.open)} طلب مفتوح، و${ar(s.approved)} طلب معتمد، و${ar(s.claims)} مطالبة.`,
        `إجمالي تحمّلك على المطالبات ${formatEGP(s.share)}.`,
      ];
      if (appt) parts.push(`أقرب موعد ليك: ${appt.provider_name} في ${appt.scheduled_at}.`);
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
      return `${ar(s.open)} طلب موافقة مفتوح، و${ar(s.open_claims)} مطالبة محسوبة مستنية سداد بإجمالي ${formatEGP(s.due)}، و${ar(s.appts)} موعد محجوز.`;
    }
    if (user.role === 'approvals') {
      const s = q.get(db, `SELECT
          (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open,
          (SELECT COUNT(*) FROM approval_requests WHERE status = 'approved') AS approved,
          (SELECT COUNT(*) FROM documents WHERE status = 'requested') AS docs`);
      return `عندك ${ar(s.open)} طلب محتاج قرار، و${ar(s.approved)} طلب معتمد، و${ar(s.docs)} مستند مطلوب من المشتركين.`;
    }
    if (user.role === 'claims') {
      const s = q.get(db, `SELECT
          (SELECT COUNT(*) FROM claims WHERE status = 'received') AS received,
          (SELECT COUNT(*) FROM claims WHERE status IN ('calculated','partially_paid')) AS open,
          (SELECT COALESCE(SUM(net_payable_piasters - paid_piasters), 0) FROM claims WHERE status IN ('calculated','partially_paid')) AS due`);
      return `${ar(s.received)} مطالبة مستنية تسعير، و${ar(s.open)} مطالبة جاهزة للسداد بإجمالي ${formatEGP(s.due)}.`;
    }
    const s = q.get(db, `SELECT
        (SELECT COUNT(*) FROM approval_requests WHERE status IN ('pending','documents_requested')) AS open,
        (SELECT COUNT(*) FROM claims) AS claims,
        (SELECT COUNT(*) FROM providers WHERE active = 1) AS providers,
        (SELECT COALESCE(SUM(paid_piasters), 0) FROM claims) AS paid`);
    return `المنصة فيها ${ar(s.open)} طلب مفتوح، و${ar(s.claims)} مطالبة، و${ar(s.providers)} مقدم خدمة، وإجمالي المسدّد ${formatEGP(s.paid)}.`;
  };

  // ===== القواعد والمستندات =====
  const rulesFor = (service, providerId) => {
    const price = providerId ? effectivePrice(db, providerId, service.id, service.contract_price_piasters).price : service.contract_price_piasters;
    const lines = [
      `«${service.name}» (${service.code}) — تصنيف ${service.category}.`,
      `موافقة مسبقة: ${service.requires_preapproval ? 'مطلوبة' : 'مش مطلوبة'}.`,
      `سعر التعاقد ${formatEGP(service.contract_price_piasters)}${providerId ? `، وسعر مقدم الخدمة ${formatEGP(price)}` : ''}.`,
      `تحمّل المريض ${(service.patient_share_bps / 100).toFixed(1)}%${service.patient_share_cap_piasters ? ` بحد أقصى ${formatEGP(service.patient_share_cap_piasters)}` : ''}، ومصاريف إدارية ${(service.admin_fee_bps / 100).toFixed(1)}%.`,
      service.annual_limit_count ? `الحد السنوي ${service.annual_limit_count} مرة.` : 'مفيش حد سنوي محدد.',
    ];
    const docs = ['تقرير الطبيب المعالج'];
    if (service.category === 'أشعة') docs.push('تقرير الأشعة السابقة', 'تحاليل حديثة');
    if (service.category === 'تحاليل') docs.push('طلب التحليل من الطبيب');
    if (service.category === 'عمليات') docs.push('تقرير التخدير', 'الفحوصات قبل العملية');
    if (service.category === 'أدوية') docs.push('الروشتة موقعة ومختومة');
    if (service.category === 'عيادات خارجية' || service.category === 'علاج طبيعي') docs.push('الروشتة أو إحالة الطبيب');
    lines.push(`المستندات المطلوبة: ${docs.join('، ')}.`);
    return lines.join(' ');
  };

  const SERVICE_KEYWORDS = [
    [/رنين|مغناطيس|أشعة/, 'RAD-MRI'],
    [/تحليل|تحاليل|دم|cbc/i, 'LAB-CBC'],
    [/استشار|عيادة/, 'CONSULT-01'],
    [/زائدة|عملية|جراح/, 'SURG-APP'],
    [/دواء|أدوية|روشتة/, 'DRUG-30'],
    [/طبيعي|جلسات/, 'PHYSIO-06'],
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

  // ===== الصفحة =====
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

    // مين ينفع نبعتله: المشترك بيبعت لمقدمي الخدمة، ومقدم الخدمة بيبعت للكليمز/الموافقات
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

    res.render('assistant/index', {
      title: 'مساعدك',
      threads, active, messages, services, providers, peerTargets, myEntities, appointments,
      PROVIDER_TYPES, DOC_TYPES,
    });
  });

  // ===== رسالة نصية =====
  r.post('/message', (req, res) => {
    const user = req.user;
    const body = String(req.body.body || '').trim().slice(0, 600);
    if (!body) throw new HttpError(400, 'اكتب رسالة الأول.');
    const threadId = Number(req.body.thread_id) || selfThread(user).id;
    const thread = q.get(db, 'SELECT * FROM assistant_threads WHERE id = ? AND owner_user_id = ?', threadId, user.id);
    if (!thread) throw new HttpError(404, 'المحادثة غير موجودة.');

    addMessage(thread.id, 'user', body);

    if (thread.kind === 'peer') {
      // الرسالة بتوصل لمساعد الطرف التاني، ومساعده بيرد
      const peerUser = q.get(db, 'SELECT * FROM users WHERE id = ?', thread.peer_user_id);
      if (peerUser) {
        const mirror = peerThread(peerUser, user, `محادثة مع مساعد ${user.full_name}`);
        addMessage(mirror.id, 'peer', body);
      }
      const reply = `تم توصيل رسالتك لمساعد ${peerUser ? peerUser.full_name : 'الطرف التاني'}. لما يرد هتلاقي الرد هنا.`;
      addMessage(thread.id, 'assistant', reply);
      setFlash(db, req, 'تم إرسال الرسالة.');
      return res.redirect(303, `/assistant?thread=${thread.id}`);
    }

    const lower = body.toLowerCase();
    let reply;
    let action = null;

    if (/(قواعد|مستند|لائحة|تحمل|سقف)/.test(body)) {
      const service = findService(body) || q.get(db, 'SELECT * FROM services WHERE active = 1 ORDER BY id LIMIT 1');
      reply = `دي قواعد الخدمة والمستندات المطلوبة: ${rulesFor(service, user.role === 'member' ? null : null)}`;
      action = 'rules';
    } else if (/(موعد|احجز|حجز)/.test(body)) {
      reply = user.role === 'member'
        ? 'أقدر أحجزلك موعد. استخدم «حجز موعد» تحت واختار مقدم الخدمة والتاريخ، وأنا هسجّله وأبلّغ مقدم الخدمة.'
        : 'حجز المواعيد متاح لحسابات المشتركين.';
      action = 'appointment_help';
    } else if (/(ابعت|أرسل|ارسل|نتائج)/.test(body) && user.role === 'member') {
      reply = 'عشان أبعت نتائجك لمساعد الدكتور، استخدم «إرسال لمساعد مقدم الخدمة» تحت واختار الطلب ومقدم الخدمة.';
      action = 'send_help';
    } else if (/(طلب|موافقة)/.test(body) && user.role === 'member') {
      const service = findService(body);
      const provider = findProvider(body);
      const amount = (body.match(/(\d[\d,\.]*)/) || [])[1];
      if (service && provider && amount) {
        const created = createRequest(user, service, provider, amount, `طلب من مساعد الحساب: ${body}`);
        reply = created.message;
        action = 'request.created';
      } else {
        const missing = [];
        if (!service) missing.push('الخدمة');
        if (!provider) missing.push('مقدم الخدمة');
        if (!amount) missing.push('المبلغ التقديري');
        reply = `تحت أمرك نعمل طلب موافقة، بس ناقص: ${missing.join('، ')}. استخدم «طلب موافقة جديد» تحت واملأ البيانات، وأنا هبعت الطلب وأقولك المستندات المطلوبة.`;
        action = 'request_help';
      }
    } else if (/(ملخص|حسابي|أرقام|تقفيل|وضعي)/.test(body)) {
      reply = summaryFor(user);
      action = 'summary';
    } else {
      reply = `${summaryFor(user)} اكتب «ملخص» للأرقام، «قواعد» لقواعد الخدمة والمستندات، أو استخدم الأفعال السريعة.`;
      action = 'summary';
    }

    addMessage(thread.id, 'assistant', reply, action);
    q.run(db, 'UPDATE assistant_threads SET last_intent = ? WHERE id = ?', action, thread.id);
    audit(db, user.id, 'assistant.message', 'assistant_thread', thread.id, { action });
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== إنشاء طلب موافقة من المساعد =====
  const createRequest = (user, service, provider, amountRaw, recommendation) => {
    const amount = parseAmountToPiasters(amountRaw);
    if (!amount) throw new HttpError(400, 'المبلغ التقديري غير صحيح.');
    const price = effectivePrice(db, provider.id, service.id, service.contract_price_piasters);
    const estimate = computeClaim({
      invoicePiasters: amount,
      contractPricePiasters: price.price,
      patientShareBps: service.patient_share_bps,
      patientShareCapPiasters: service.patient_share_cap_piasters,
      adminFeeBps: service.admin_fee_bps,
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
      preAuth ? `موافقة مسبقة سارية رقم ${preAuth.auth_no}.` : null,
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
        });
        claimNo = claim.claimNo;
        notifyRole(db, 'claims', {
          title: 'مطالبة جديدة من موافقة مسبقة',
          body: `المطالبة ${claimNo} من الطلب ${no} — ${service.name} / ${provider.name}.`,
          link: `/claims/${claim.id}`,
        });
      } else {
        notifyRole(db, 'approvals', {
          title: 'طلب موافقة جديد',
          body: `${user.full_name} قدّم طلب ${no} — ${service.name} عند ${provider.name} (عن طريق المساعد).`,
          link: `/approvals/${ins.lastId}`,
        });
      }
      notifyProvider(db, provider.id, {
        title: preAuth ? `طلب معتمد بموافقة مسبقة ${no}` : 'طلب موافقة جديد لمقدم الخدمة',
        body: preAuth
          ? `طلب ${no} — ${service.name} للمشترك ${user.full_name} معتمد بموجب الموافقة ${preAuth.auth_no}.`
          : `طلب ${no} — ${service.name} للمشترك ${user.full_name}.`,
        link: `/portal/requests/${ins.lastId}`,
      });
      return { id: ins.lastId, no, claimNo };
    });
    return {
      id: created.id,
      no: created.no,
      message: `عملت الطلب ${created.no}: ${service.name} عند ${provider.name} بمبلغ تقديري ${formatEGP(amount)}. `
        + `سعر مقدم الخدمة ${formatEGP(price.price)}، وتحمّلك التقديري ${formatEGP(estimate.patientShare)}. `
        + (preAuth
          ? `الطلب اتغطّى بالموافقة المسبقة ${preAuth.auth_no} واتولّدت المطالبة ${created.claimNo} من غير انتظار مراجعة. `
          : `${rulesFor(service, provider.id)} الطلب اتحوّل لقسم الموافقات. `),
    };
  };

  r.post('/actions/request', (req, res) => {
    const user = req.user;
    if (user.role !== 'member') throw new HttpError(403, 'إنشاء الطلبات متاح لحساب المشترك.');
    const service = q.get(db, 'SELECT * FROM services WHERE id = ? AND active = 1', id(req.body.service_id, { field: 'الخدمة' }));
    if (!service) throw new HttpError(404, 'الخدمة غير موجودة.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ? AND active = 1', id(req.body.provider_id, { field: 'مقدم الخدمة' }));
    if (!provider) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    const recommendation = text(req.body.recommendation, { field: 'التوصية الطبية', max: 1000, min: 5 });
    const thread = selfThread(user);
    const result = createRequest(user, service, provider, req.body.amount, recommendation);
    addMessage(thread.id, 'user', `اعملي طلب موافقة: ${service.name} عند ${provider.name} بمبلغ ${req.body.amount}.`);
    addMessage(thread.id, 'assistant', result.message, 'request.created');
    setFlash(db, req, `تم إنشاء الطلب ${result.no || ''} وإرساله للموافقات.`);
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== حجز موعد =====
  r.post('/actions/appointment', (req, res) => {
    const user = req.user;
    if (user.role !== 'member') throw new HttpError(403, 'حجز المواعيد متاح لحساب المشترك.');
    const provider = q.get(db, 'SELECT * FROM providers WHERE id = ? AND active = 1', id(req.body.provider_id, { field: 'مقدم الخدمة' }));
    if (!provider) throw new HttpError(404, 'مقدم الخدمة غير موجود.');
    const serviceId = req.body.service_id ? id(req.body.service_id, { field: 'الخدمة' }) : null;
    const service = serviceId ? q.get(db, 'SELECT * FROM services WHERE id = ?', serviceId) : null;
    const date = text(req.body.date, { field: 'التاريخ', max: 20 });
    const time = text(req.body.time, { field: 'الوقت', max: 10 });
    const scheduledAt = `${date} ${time}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      throw new HttpError(400, 'التاريخ والوقت غير صحيحين.');
    }
    const note = String(req.body.note || '').trim().slice(0, 300) || null;
    const thread = selfThread(user);
    const ins = q.run(db, `INSERT INTO appointments (member_id, provider_id, service_id, scheduled_at, status, note, created_by, created_at)
                           VALUES (?,?,?,?, 'booked', ?, ?, ?)`,
    user.id, provider.id, serviceId, scheduledAt, note, user.id, nowIso());
    audit(db, user.id, 'appointment.created', 'appointment', ins.lastId, { providerId: provider.id, scheduledAt });
    notifyProvider(db, provider.id, {
      title: 'موعد جديد',
      body: `${user.full_name} حجز موعد ${scheduledAt}${service ? ' — ' + service.name : ''}.`,
      link: '/portal/requests',
    });
    notify(db, user.id, {
      title: 'تم حجز الموعد',
      body: `${provider.name} — ${scheduledAt}${service ? ' — ' + service.name : ''}.`,
      link: '/member',
    });
    addMessage(thread.id, 'user', `احجزلي موعد عند ${provider.name} يوم ${scheduledAt}.`);
    addMessage(thread.id, 'assistant',
      `تم حجز الموعد عند ${provider.name} يوم ${scheduledAt}${service ? ' — ' + service.name : ''}. بلّغت مقدم الخدمة، والموعد ظاهر في حسابك وفي بوابته.`,
      'appointment.created');
    setFlash(db, req, `تم حجز الموعد عند ${provider.name} — ${scheduledAt}.`);
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  // ===== إرسال لمساعد حساب تاني =====
  r.post('/actions/send', (req, res) => {
    const user = req.user;
    const peerId = id(req.body.peer_user_id, { field: 'مساعد الحساب' });
    const peerUser = q.get(db, 'SELECT u.*, p.name AS provider_name FROM users u LEFT JOIN providers p ON p.id = u.provider_id WHERE u.id = ?', peerId);
    if (!peerUser) throw new HttpError(404, 'حساب الطرف التاني غير موجود.');
    const body = text(req.body.body, { field: 'الرسالة', max: 600, min: 3 });
    const entityId = req.body.entity_id ? Number(req.body.entity_id) : null;

    let extra = '';
    if (user.role === 'member' && entityId) {
      const entity = q.get(db, `SELECT ar.*, s.name AS service_name FROM approval_requests ar
                                JOIN services s ON s.id = ar.service_id
                                WHERE ar.id = ? AND ar.member_id = ?`, entityId, user.id);
      if (!entity) throw new HttpError(404, 'الطلب غير موجود.');
      const docs = q.all(db, `SELECT title, status FROM documents WHERE entity_type = 'request' AND entity_id = ?`, entityId);
      const accepted = docs.filter((d) => d.status === 'accepted' || d.status === 'received').map((d) => d.title);
      extra = ` بخصوص الطلب ${entity.request_no} (${entity.service_name})`
        + (accepted.length ? ` — النتائج المرفقة: ${accepted.join('، ')}.` : ' — مفيش مستندات مرفوعة لسه.');
    }

    const thread = peerThread(user, peerUser, `محادثة مع مساعد ${peerUser.full_name}`);
    const mirror = peerThread(peerUser, user, `محادثة مع مساعد ${user.full_name}`);
    const full = `${body}${extra}`;
    addMessage(thread.id, 'user', body);
    addMessage(thread.id, 'peer', full);
    addMessage(mirror.id, 'peer', full);
    // رد تلقائي من مساعد الطرف التاني
    const autoReply = peerUser.role === 'provider'
      ? `استلمت رسالة ${user.full_name}.${extra} هتتراجع مع ملف الطلب، وأي تحديث هيوصلك هنا وفي حسابك.`
      : `استلمت رسالة ${user.full_name} وهتتراجع من الفريق المختص.`;
    addMessage(mirror.id, 'assistant', autoReply);
    addMessage(thread.id, 'assistant', autoReply);

    notify(db, peerUser.id, {
      title: 'رسالة من مساعد حساب',
      body: `${user.full_name}: ${body.slice(0, 120)}`,
      link: `/assistant?thread=${mirror.id}`,
    });
    audit(db, user.id, 'assistant.peer_message', 'assistant_thread', thread.id, { peerId: peerUser.id });
    setFlash(db, req, `تم إرسال الرسالة لمساعد ${peerUser.full_name}.`);
    res.redirect(303, `/assistant?thread=${thread.id}`);
  });

  return r;
}
