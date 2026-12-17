// جولة كسر (break tour) على النسخة الشغالة: بتدخل بكل الحسابات، وبتنفّذ السيناريوهات
// الحرجة (كشوف + باتش مطالبات، تسعير وسداد كامل وجزئي، وثائق، صرف أدوية، ومحاولات
// فتح بيانات حساب تاني)، وبترجّع تقرير PASS/FAIL لكل خطوة.
//
// التشغيل:
//   BASE_URL=https://selfcare-pilot.onrender.com node scripts/break-tour.mjs
//   BASE_URL=http://127.0.0.1:3000 node scripts/break-tour.mjs
//
// ملاحظة: السكربت بيكتب بيانات تجريبية على النسخة اللي بتشغّل عليها (طلبات، مطالبات، وثائق، صرف).
// ممنوع تشغيله على قاعدة فيها بيانات حقيقية.

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const PASSWORD = process.env.PILOT_PASSWORD || 'Pilot@12345';
const PROVIDER_PASSWORD = process.env.PILOT_PROVIDER_PASSWORD || 'Provider@2026';

const results = [];
let currentGroup = '';

const group = (name) => { currentGroup = name; console.log(`\n=== ${name} ===`); };

function record(name, ok, info = '') {
  results.push({ group: currentGroup, name, ok, info });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? ` — ${info}` : ''}`);
  return ok;
}

const check = (name, cond, info = '') => record(name, Boolean(cond), info);

class Sess {
  constructor(label, email, password) {
    this.label = label;
    this.email = email;
    this.password = password;
    this.jar = new Map();
    this.csrf = '';
    this.lastHtml = '';
  }

  async raw(method, path, { form } = {}) {
    const url = path.startsWith('http') ? path : BASE + path;
    const headers = {};
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) {
      const usp = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) {
        if (Array.isArray(v)) v.forEach((x) => usp.append(k, String(x)));
        else if (v !== undefined && v !== null) usp.append(k, String(v));
      }
      body = usp.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(url, { method, headers, body, redirect: 'manual' });
    const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of cookies) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
      if (i > 0) this.jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    const text = await res.text();
    return { status: res.status, location: res.headers.get('location') || '', text };
  }

  async get(path) {
    const r = await this.raw('GET', path);
    this.lastHtml = r.text;
    const m = r.text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return r;
  }

  async post(path, fields = {}, { csrf = true } = {}) {
    if (csrf && !this.csrf) await this.get('/');
    return this.raw('POST', path, { form: csrf ? { _csrf: this.csrf, ...fields } : { ...fields } });
  }

  async login() {
    const r = await this.post('/login', { email: this.email, password: this.password, next: '' }, { csrf: false });
    if (r.status === 303 || r.status === 302) {
      const home = await this.get(r.location || '/');
      return { ok: home.status === 200, status: home.status, location: r.location };
    }
    return { ok: false, status: r.status, text: r.text };
  }
}

const ids = (html, re) => [...html.matchAll(re)].map((m) => m[1]);
const uniq = (a) => [...new Set(a)];
const optionsOf = (html, name) => {
  const idx = html.indexOf(`name="${name}"`);
  if (idx < 0) return [];
  const sel = html.slice(idx).split('</select>')[0] || '';
  return uniq([...sel.matchAll(/value="(\d+)"/g)].map((m) => m[1]));
};
const checkboxes = (html, name) => uniq([...html.matchAll(new RegExp(`name="${name}" value="(\\d+)"`, 'g'))].map((m) => m[1]));
const hasText = (html, s) => html.includes(s);

// يقرأ رقم من جدول الحساب: <td>label…</td><td class="num">1,234.00 ج.م</td>
const money = (html, label) => {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<td>${esc}[^<]*</td>\\s*<td class="num">([^<]*)</td>`);
  const m = html.match(re);
  if (!m) return null;
  const num = (m[1].match(/-?\s*([\d,]+\.\d{2})/) || [])[1];
  if (!num) return null;
  return Math.round(Number(num.replace(/,/g, '')) * 100);
};

const today = () => new Date().toISOString().slice(0, 10);

async function main() {
  console.log(`جولة كسر على ${BASE}`);

  const health = await new Sess('anon').raw('GET', '/healthz');
  check('healthz بيرد 200 وبيقول النسخة', health.status === 200, `status=${health.status} ${health.text.slice(0, 80)}`);

  // ===== 1) الدخول =====
  group('الدخول لكل الحسابات');
  const accounts = {
    admin: ['admin@demo.local', PASSWORD],
    approvals: ['approvals@demo.local', PASSWORD],
    claims: ['claims@demo.local', PASSWORD],
    member: ['member@demo.local', PASSWORD],
    hospital: ['hospital@demo.local', PROVIDER_PASSWORD],
    ortho: ['doctor.ortho@demo.local', PROVIDER_PASSWORD],
    internal: ['doctor.internal@demo.local', PROVIDER_PASSWORD],
    pharmacy: ['pharmacy@demo.local', PROVIDER_PASSWORD],
  };
  const S = {};
  for (const [key, [email, pass]] of Object.entries(accounts)) {
    const s = new Sess(key, email, pass);
    const out = await s.login();
    check(`دخول ${email}`, out.ok && out.status === 200, `status=${out.status}`);
    S[key] = s;
  }

  const anon = new Sess('anon');
  const anonMember = await anon.get('/member');
  check('من غير دخول: /member بيحوّل للدخول', [302, 303].includes(anonMember.status) && hasText(anonMember.location, '/login'), `status=${anonMember.status} loc=${anonMember.location}`);

  // ===== 2) حساب مشترك تاني (لعزل البيانات) =====
  group('إنشاء مشترك تاني عبر شاشة المسؤول');
  const m2email = 'member2@demo.local';
  const adminUsers = await S.admin.get('/admin/users');
  check('المسؤول بيفتح شاشة المستخدمين', adminUsers.status === 200);
  if (!hasText(adminUsers.text, m2email)) {
    const created = await S.admin.post('/admin/users', {
      full_name: 'سالي فؤاد', email: m2email, role: 'member', password: PASSWORD, employee_no: 'EMP-2002',
    });
    check('إنشاء مشترك تاني', [302, 303].includes(created.status), `status=${created.status}`);
  } else {
    check('إنشاء مشترك تاني (موجود بالفعل)', true);
  }
  const m2 = new Sess('member2', m2email, PASSWORD);
  const m2login = await m2.login();
  check('دخول المشترك التاني', m2login.ok, `status=${m2login.status}`);

  // ===== 3) كشف إلكتروني + باتش مطالبات من الواجهة =====
  group('كشف إلكتروني + باتش مطالبات (د. أحمد سمير)');
  const visitNew = await S.ortho.get('/visits/new');
  check('فتح شاشة كشف جديد', visitNew.status === 200);
  const members = optionsOf(visitNew.text, 'member_id');
  const svcIds = checkboxes(visitNew.text, 'service_ids');
  check('شاشة الكشف فيها مشتركين وخدمات', members.length > 0 && svcIds.length > 0, `members=${members.length} services=${svcIds.length}`);

  const memberOpt = members[0];
  const visitCreate = await S.ortho.post('/visits', {
    member_id: memberOpt,
    visit_date: today(),
    complaint: 'صداع ومتابعة عامة — جولة كسر',
    diagnosis: 'صداع توتري بسيط',
    plan: 'تحاليل واستشارة متابعة',
    service_ids: svcIds.slice(0, 2),
  });
  const visitLoc = visitCreate.location || '';
  const visitId = (visitLoc.match(/\/visits\/(\d+)/) || [])[1];
  check('إنشاء كشف بخدمتين', [302, 303].includes(visitCreate.status) && visitId, `status=${visitCreate.status} loc=${visitLoc}`);

  let visitPage = visitId ? await S.ortho.get(`/visits/${visitId}`) : { status: 0, text: '' };
  check('صفحة الكشف بتفتح', visitPage.status === 200, `status=${visitPage.status}`);
  const visitNo = (visitPage.text.match(/VIS-\d{4}-\d{4}/) || [])[0];
  check('الكشف ليه كود VIS', Boolean(visitNo), visitNo || 'مفيش');
  const svcCodes = uniq(ids(visitPage.text, /(SVC-\d{4}-\d{4})/g));
  check('كل خدمة على الكشف ليه كود SVC', svcCodes.length >= 2, svcCodes.join(', '));

  const addSvc = svcIds.length > 2
    ? await S.ortho.post(`/visits/${visitId}/services`, { service_id: svcIds[2], note: 'خدمة إضافية من جولة الكسر' })
    : { status: 0, location: '' };
  check('إضافة خدمة على كشف قائم', [302, 303].includes(addSvc.status), `status=${addSvc.status}`);
  visitPage = visitId ? await S.ortho.get(`/visits/${visitId}`) : { text: '' };
  check('الخدمة الإضافية ظهرت بكود', uniq(ids(visitPage.text, /(SVC-\d{4}-\d{4})/g)).length >= 3, '');

  const batchesPage = await S.ortho.get('/batches');
  check('شاشة باتش المطالبات بتفتح', batchesPage.status === 200);
  const pendingClaims = checkboxes(batchesPage.text, 'claim_ids');
  check('في خدمات جاهزة للباتش', pendingClaims.length > 0, `count=${pendingClaims.length}`);

  const batchPost = pendingClaims.length
    ? await S.ortho.post('/batches', { claim_ids: pendingClaims, note: 'باتش جولة الكسر' })
    : { status: 0, location: '' };
  check('تقديم الباتش', [302, 303].includes(batchPost.status), `status=${batchPost.status}`);

  const batchesAfter = await S.ortho.get('/batches');
  const batchNo = (batchesAfter.text.match(/BT-\d{4}-\d{4}/) || [])[0];
  check('الباتش ليه رقم BT', Boolean(batchNo), batchNo || 'مفيش');
  const invoiceNos = uniq(ids(batchesAfter.text, new RegExp(`(${batchNo}-\\d{2})`, 'g')));
  check('كل خدمة في الباتش ليه رقم إنفويس', invoiceNos.length >= 1, invoiceNos.slice(0, 4).join(', '));

  const pendingAfter = checkboxes(batchesAfter.text, 'claim_ids');
  check('الخدمات اللي اتقدّمت خرجت من قائمة الانتظار', !pendingClaims.some((c) => pendingAfter.includes(c)), `before=${pendingClaims.length} after=${pendingAfter.length}`);

  // كود الكشف وكود الخدمة بيفتحوا صفحتهم
  if (visitNo) {
    const byVisitCode = await S.ortho.get(`/v/${visitNo}`);
    check('لينك كود الكشف بيفتح الكشف', [200, 303].includes(byVisitCode.status), `status=${byVisitCode.status}`);
  }
  if (svcCodes.length) {
    const bySvcCode = await S.ortho.get(`/s/${svcCodes[0]}`);
    check('لينك كود الخدمة بيفتح الخدمة', [200, 303].includes(bySvcCode.status), `status=${bySvcCode.status}`);
  }

  // ===== 4) تسعير وسداد (كامل وجزئي) =====
  group('تسعير مطالبة + سداد جزئي + سداد كامل');
  const receivedList = await S.claims.get('/claims?tab=received');
  check('شاشة الكليمز بتفتح (بانتظار التسعير)', receivedList.status === 200);
  const receivedIds = uniq(ids(receivedList.text, /\/claims\/(\d+)"/g));
  const target = receivedIds[0];
  check('في مطالبة بانتظار التسعير', Boolean(target), `claim=${target || 'مفيش'}`);

  if (target) {
    const detail = await S.claims.get(`/claims/${target}`);
    check('صفحة المطالبة بتفتح', detail.status === 200);
    const claimNo = (detail.text.match(/CLM-\d{4}-\d{4}/) || [])[0];
    const calc = await S.claims.post(`/claims/${target}/calculate`, { invoice_no: 'INV-TOUR-1', invoice_amount: '5000' });
    check('تسعير المطالبة', [302, 303].includes(calc.status), `status=${calc.status} ${calc.text.slice(0, 120)}`);

    const afterCalc = await S.claims.get(`/claims/${target}`);
    const invoice = money(afterCalc.text, 'قيمة الفاتورة');
    const billable = money(afterCalc.text, 'المحتسب على سعر التعاقد');
    const discount = money(afterCalc.text, 'خصم التعاقد');
    const admin = money(afterCalc.text, 'مصاريف إدارية');
    const share = money(afterCalc.text, 'تحمّل المريض');
    const net = money(afterCalc.text, 'صافي الوثيقة');
    check('المطالبة اتسعّرت (الحالة محسوبة)', hasText(afterCalc.text, 'محسوبة'));
    const mathOk = invoice === 500000 && billable !== null && net !== null && admin !== null && share !== null
      && billable === Math.min(invoice, billable)
      && discount === invoice - billable
      && net === Math.max(0, billable - admin - share);
    check('حساب المطالبة متسق (محتسب − إداري − تحمل = صافي)', mathOk,
      `invoice=${invoice} billable=${billable} discount=${discount} admin=${admin} share=${share} net=${net}`);
    const capOk = share !== null && share <= 1500000;
    check('تحمّل المريض معقول', capOk, `share=${share}`);

    const partial = Math.floor((net || 0) / 2);
    const payPartial = await S.claims.post(`/claims/${target}/pay`, { mode: 'partial', amount: (partial / 100).toFixed(2), method: 'bank_transfer', reference: 'TRF-TOUR-P' });
    check('سداد جزئي', [302, 303].includes(payPartial.status), `status=${payPartial.status} ${payPartial.text.slice(0, 100)}`);
    const afterPartial = await S.claims.get(`/claims/${target}`);
    check('حالة المطالبة بقت «مسددة جزئيًا»', hasText(afterPartial.text, 'مسددة جزئيًا'));
    const paidAfterPartial = money(afterPartial.text, 'المسدّد');
    const remainingAfterPartial = money(afterPartial.text, 'المتبقي');
    check('المسدّد والمتبقي بعد الجزئي صح', paidAfterPartial === partial && remainingAfterPartial === (net - partial),
      `paid=${paidAfterPartial} remaining=${remainingAfterPartial} expected_paid=${partial}`);

    const payFull = await S.claims.post(`/claims/${target}/pay`, { mode: 'full', method: 'cash', reference: 'CASH-TOUR' });
    check('سداد كامل للمتبقي', [302, 303].includes(payFull.status), `status=${payFull.status}`);
    const afterFull = await S.claims.get(`/claims/${target}`);
    check('المطالبة اتسددت بالكامل', hasText(afterFull.text, 'مسددة بالكامل'));
    check('المتبقي صفر', money(afterFull.text, 'المتبقي') === 0, `remaining=${money(afterFull.text, 'المتبقي')}`);

    const payAgain = await S.claims.post(`/claims/${target}/pay`, { mode: 'full', method: 'cash' });
    check('منع سداد تاني بعد السداد الكامل', payAgain.status === 409, `status=${payAgain.status}`);
    const calcAgain = await S.claims.post(`/claims/${target}/calculate`, { invoice_no: 'INV-TOUR-2', invoice_amount: '100' });
    check('منع إعادة التسعير بعد السداد', calcAgain.status === 409, `status=${calcAgain.status}`);

    // دفعة مجمعة على مستوى مقدم الخدمة
    const payPage = await S.claims.get('/payments');
    check('شاشة الدفع بتفتح', payPage.status === 200);
    const provOpts = optionsOf(payPage.text, 'provider');
    let batchOk = false;
    let batchInfo = 'مفيش مطالبات مفتوحة';
    for (const pid of provOpts.slice(0, 8)) {
      const due = await S.claims.get(`/payments?provider=${pid}`);
      const openIds = checkboxes(due.text, 'claim_ids');
      if (!openIds.length) continue;
      const pay = await S.claims.post('/payments/batch', {
        provider_id: pid, claim_ids: openIds, method: 'bank_transfer', reference: 'TRF-BATCH-TOUR', note: 'دفعة جولة كسر',
      });
      batchOk = [302, 303].includes(pay.status);
      batchInfo = `provider=${pid} claims=${openIds.length} status=${pay.status}`;
      if (batchOk) {
        const batchPage = await S.claims.get(pay.location || '/payments');
        check('صفحة الدفعة المجمعة بتفتح وفيها رقم PAY', batchPage.status === 200 && hasText(batchPage.text, 'PAY-'), `status=${batchPage.status}`);
      }
      break;
    }
    check('تسجيل دفعة مجمعة لمقدم خدمة', batchOk, batchInfo);

    // CSRF
    const noCsrf = await S.claims.post(`/claims/${target}/pay`, { mode: 'full', method: 'cash' }, { csrf: false });
    check('منع POST من غير CSRF', noCsrf.status === 403, `status=${noCsrf.status}`);
  }

  // ===== 5) الوثائق =====
  group('رفع/طلب/مراجعة مستند');
  const memberHome = await S.member.get('/member');
  check('صفحة المشترك بتفتح', memberHome.status === 200);
  const myReqIds = uniq(ids(memberHome.text, /\/member\/requests\/(\d+)/g));
  const myReq = myReqIds[0];
  check('المشترك عنده طلبات', Boolean(myReq), `request=${myReq || 'مفيش'}`);

  if (myReq) {
    const upload = await S.member.post('/documents', {
      entity_type: 'request', entity_id: myReq, doc_type: 'lab_result',
      title: 'تحليل صورة دم — جولة كسر', reference: 'DOC-TOUR-1', note: 'مرفوع من جولة الكسر',
      back: `/member/requests/${myReq}`,
    });
    check('المشترك بيرفع مستند على طلبه', [302, 303].includes(upload.status), `status=${upload.status} ${upload.text.slice(0, 120)}`);

    const reqPage = await S.member.get(`/member/requests/${myReq}`);
    check('المستند ظاهر على الطلب بحالة «مستلم»', hasText(reqPage.text, 'تحليل صورة دم — جولة كسر') && hasText(reqPage.text, 'مستلم'));

    const requestDoc = await S.approvals.post('/documents', {
      entity_type: 'request', entity_id: myReq, doc_type: 'medical_report',
      title: 'تقرير الطبيب — جولة كسر', note: 'مطلوب قبل القرار', as_request: '1',
      back: `/approvals/${myReq}`,
    });
    check('الموافقات بتطلب مستند من المشترك', [302, 303].includes(requestDoc.status), `status=${requestDoc.status}`);

    const reqPage2 = await S.member.get(`/member/requests/${myReq}`);
    check('المشترك شايف المستند المطلوب', hasText(reqPage2.text, 'تقرير الطبيب — جولة كسر') && hasText(reqPage2.text, 'مطلوب'));

    const docIds = uniq(ids(reqPage2.text, /action="\/documents\/(\d+)\/status"/g));
    const docsList = await S.approvals.get('/documents');
    const allDocIds = uniq(ids(docsList.text, /action="\/documents\/(\d+)\/status"/g));
    const acceptId = allDocIds[0] || docIds[0];
    check('الموافقات شايفة مستندات للمراجعة', Boolean(acceptId), `doc=${acceptId || 'مفيش'}`);
    if (acceptId) {
      const accept = await S.approvals.post(`/documents/${acceptId}/status`, { status: 'accepted', back: '/documents' });
      check('قبول المستند', [302, 303].includes(accept.status), `status=${accept.status}`);
    }

    const uploadOther = await m2.post('/documents', {
      entity_type: 'request', entity_id: myReq, doc_type: 'other', title: 'محاولة رفع على طلب حد تاني',
    });
    check('مشترك تاني مايقدرش يرفع مستند على طلب مش بتاعه', uploadOther.status === 404, `status=${uploadOther.status}`);
  }

  // ===== 6) صرف الأدوية =====
  group('صرف أدوية من بوابة الصيدلية');
  const dispNew = await S.pharmacy.get('/dispense/new?member=EMP-1001');
  check('شاشة الصرف بتفتح بكود المشترك', dispNew.status === 200 && hasText(dispNew.text, 'EMP-1001'), `status=${dispNew.status}`);
  const drugIds = uniq(ids(dispNew.text, /name="drug_ids" value="(\d+)"/g));
  check('كتالوج الأدوية ظاهر في الشاشة', drugIds.length > 0, `drugs=${drugIds.length}`);

  const wrongCode = await S.pharmacy.post('/dispense', {
    member_code: 'EMP-9999', drug_ids: drugIds[0] || '1', [`dose_${drugIds[0] || 1}`]: '1', [`times_${drugIds[0] || 1}`]: '1', [`days_${drugIds[0] || 1}`]: '30',
  });
  const wrongMsg = (wrongCode.text.match(/flash flash-\w+">([^<]+)</) || [])[1] || '';
  check('كود مشترك غلط بيرجع 400 برسالة واضحة (مش 404)', wrongCode.status === 400 && hasText(wrongCode.text, 'كود المشترك'),
    `status=${wrongCode.status} msg=${wrongMsg.slice(0, 60)}`);

  if (drugIds.length) {
    const pick = drugIds[drugIds.length - 1];
    const disp = await S.pharmacy.post('/dispense', {
      member_code: 'EMP-1001', drug_ids: pick, [`dose_${pick}`]: '1', [`times_${pick}`]: '2', [`days_${pick}`]: '10',
      note: 'صرف جولة الكسر', confirm_recent: '1',
    });
    check('صرف دواء لمشترك بكود صحيح', [302, 303].includes(disp.status), `status=${disp.status} ${disp.text.slice(0, 160)}`);
    if ([302, 303].includes(disp.status)) {
      const receipt = await S.pharmacy.get(disp.location || '/dispense');
      check('إيصال الصرف بيفتح وفيه كود DSP', receipt.status === 200 && hasText(receipt.text, 'DSP-'), `status=${receipt.status}`);
    }
  }

  // ===== 7) محاولات فتح بيانات حساب تاني =====
  group('عزل البيانات: محاولات فتح بيانات حساب تاني');
  const memberReqPage = await S.member.get(`/member/requests/${myReq}`);
  const memberClaimNos = uniq(ids(memberReqPage.text, /(CLM-\d{4}-\d{4})/g));
  const otherRequest = await m2.get(`/member/requests/${myReq}`);
  check('مشترك تاني: طلب مش بتاعه بيرجع 404', otherRequest.status === 404, `status=${otherRequest.status}`);
  const otherClaimPage = await m2.get('/member/claims');
  const leaks = memberClaimNos.filter((no) => hasText(otherClaimPage.text, no));
  check('مشترك تاني: مايشوفش مطالبات غيره', otherClaimPage.status === 200 && leaks.length === 0, `leaks=${leaks.join(',') || 'none'}`);

  const hospitalVisits = await S.hospital.get('/visits');
  const hospitalVisitId = uniq(ids(hospitalVisits.text, /\/visits\/(\d+)"/g))[0];
  const memberOnVisit = await m2.get(`/visits/${hospitalVisitId || 1}`);
  check('مشترك تاني: كشف مش بتاعه بيرجع 404', memberOnVisit.status === 404, `status=${memberOnVisit.status} visit=${hospitalVisitId}`);
  const internalOnVisit = await S.internal.get(`/visits/${hospitalVisitId || 1}`);
  check('مقدم خدمة تاني: كشف مش بتاعه بيرجع 404', internalOnVisit.status === 404, `status=${internalOnVisit.status}`);

  const memberThreads = await S.member.get('/assistant');
  const memberThreadId = uniq(ids(memberThreads.text, /\/assistant\?thread=(\d+)/g))[0];
  const memberThreadBody = 'ابعت نتائج أشعة الرنين للدكتور';
  const otherThread = await m2.get(`/assistant?thread=${memberThreadId || 1}`);
  check('مشترك تاني: محادثة مساعد مش بتاعته مايتعرضش محتواها',
    otherThread.status === 200 && !hasText(otherThread.text, memberThreadBody), `status=${otherThread.status}`);

  const postOtherThread = await m2.post('/assistant/message', { thread_id: memberThreadId || 1, body: 'محاولة كتابة في محادثة حد تاني' });
  check('مشترك تاني: مايقدرش يكتب في محادثة مساعد مش بتاعته', postOtherThread.status === 404, `status=${postOtherThread.status}`);

  // آي دي حساب member@demo.local من شاشة المسؤول (عشان نجرب إرسال رسالة لحساب مشترك تاني)
  const memberRow = (adminUsers.text.split('<tr').find((b) => hasText(b, 'member@demo.local')) || '');
  const memberId = (memberRow.match(/\/admin\/users\/(\d+)\/toggle/) || [])[1] || '4';
  const sendToOtherMember = await m2.post('/assistant/actions/send', {
    peer_user_id: memberId, body: 'رسالة من حساب مشترك تاني لمشترك أول',
  });
  check('مشترك مايقدرش يبعت رسالة لحساب مشترك تاني من المساعد', [400, 403, 404].includes(sendToOtherMember.status),
    `status=${sendToOtherMember.status}`);

  const answerMissing = await m2.post('/assistant/exchanges/999999/answer', {});
  check('محادثة مساعد غير موجودة بترجع 404 مش 500', answerMissing.status === 404, `status=${answerMissing.status}`);

  const dispList = await S.pharmacy.get('/dispense');
  const dispId = uniq(ids(dispList.text, /\/dispense\/(\d+)"/g))[0];
  const otherDisp = await m2.get(`/dispense/${dispId || 1}`);
  check('مشترك تاني: صرف مش بتاعه بيرجع 404', otherDisp.status === 404, `status=${otherDisp.status}`);

  const codeForOther = svcCodes[0];
  const svcByOther = await m2.get(`/s/${codeForOther}`);
  check('مشترك تاني: كود خدمة مش بتاعته بيرجع 404', svcByOther.status === 404, `status=${svcByOther.status}`);

  const hospitalReqIds = uniq(ids((await S.hospital.get('/portal/requests')).text, /\/portal\/requests\/(\d+)"/g));
  const portalOther = await S.internal.get(`/portal/requests/${hospitalReqIds[0] || 1}`);
  check('مقدم خدمة تاني: طلب مش بتاعه في البوابة بيرجع 404', portalOther.status === 404, `status=${portalOther.status}`);

  const hospitalClaims = uniq(ids((await S.hospital.get('/portal/claims')).text, /\/portal\/claims\/(\d+)"/g));
  const claimOther = await S.internal.get(`/portal/claims/${hospitalClaims[0] || 1}`);
  check('مقدم خدمة تاني: مطالبة مش بتاعته في البوابة بيرجع 404', claimOther.status === 404, `status=${claimOther.status}`);

  const crossBatch = await S.internal.post('/batches', { claim_ids: hospitalClaims.slice(0, 2) });
  check('مقدم خدمة مايقدرش يقدّم باتش بمطالبات مقدم تاني', crossBatch.status === 400, `status=${crossBatch.status}`);

  const adminOnMember = await S.admin.get(`/member/requests/${myReq}`);
  check('المسؤول مايدخلش بوابة المشترك', adminOnMember.status === 403, `status=${adminOnMember.status}`);

  // ===== 8) المساعد =====
  group('مساعد الحساب');
  const asstHome = await S.member.get('/assistant');
  check('صفحة المساعد بتفتح للمشترك', asstHome.status === 200);
  const summaryMsg = await S.member.post('/assistant/message', { body: 'ملخص حسابي' });
  check('المساعد بيرد على «ملخص حسابي»', [302, 303].includes(summaryMsg.status), `status=${summaryMsg.status}`);
  const asstAfter = await S.member.get('/assistant');
  check('الرد ظاهر في المحادثة', hasText(asstAfter.text, 'طلب مفتوح') || hasText(asstAfter.text, 'مطالبة'), '');

  const rulesMsg = await S.member.post('/assistant/message', { body: 'قواعد الرنين المغناطيسي' });
  const asstRules = await S.member.get('/assistant');
  check('المساعد بيرد بقواعد الخدمة والمستندات', hasText(asstRules.text, 'موافقة مسبقة') && hasText(asstRules.text, 'المستندات المطلوبة'));

  const peerTargets = optionsOf(asstHome.text, 'peer_user_id');
  const sendPeer = peerTargets.length
    ? await S.member.post('/assistant/actions/send', { peer_user_id: peerTargets[0], body: 'ابعت نتائج التحليل للدكتور', entity_id: myReq })
    : { status: 0 };
  check('إرسال رسالة لمساعد مقدم الخدمة', [302, 303].includes(sendPeer.status), `status=${sendPeer.status}`);

  const bookAppt = await S.member.post('/assistant/actions/appointment', {
    provider_id: optionsOf(asstHome.text, 'provider_id')[0] || 1, date: today(), time: '10:30', note: 'موعد جولة كسر',
  });
  check('حجز موعد من المساعد', [302, 303].includes(bookAppt.status), `status=${bookAppt.status}`);

  const askResults = await S.member.post('/assistant/ask-results', { visit_code: visitNo || 'VIS-0000-0000', question: 'إيه نتيجة التحليل؟' });
  check('سؤال مساعد الدكتور عن كشف (كود الكشف) بيتقبل', [302, 303].includes(askResults.status), `status=${askResults.status}`);

  // ===== 9) فحص عميق: أهلية الباتش، حدود السداد، صلاحيات الوثائق، عزل القوائم =====
  group('فحص عميق: أهلية الباتش وحدود السداد');
  const providerKeys = ['ortho', 'internal', 'hospital', 'pharmacy'];
  const allPending = [];
  for (const key of providerKeys) {
    const page = await S[key].get('/batches');
    if (page.status === 200) allPending.push(...checkboxes(page.text, 'claim_ids'));
  }
  const rejectedList = await S.claims.get('/claims?tab=rejected');
  const rejectedIds = uniq(ids(rejectedList.text, /\/claims\/(\d+)"/g));
  const paidInPending = rejectedIds.filter((r) => allPending.includes(r));
  check('مطالبة مرفوضة مش بتظهر كجاهزة للباتش', paidInPending.length === 0, `rejectedInPending=${paidInPending.join(',') || 'none'}`);

  const calculatedList = await S.claims.get('/claims?tab=calculated');
  const calcId = uniq(ids(calculatedList.text, /\/claims\/(\d+)"/g))[0];
  if (calcId) {
    const calcPage = await S.claims.get(`/claims/${calcId}`);
    const rem = money(calcPage.text, 'المتبقي');
    const tooMuch = await S.claims.post(`/claims/${calcId}/pay`, { mode: 'partial', amount: (((rem || 0) + 10000) / 100).toFixed(2), method: 'cash' });
    check('سداد جزئي أكبر من المتبقي بيترفض بـ400', tooMuch.status === 400, `status=${tooMuch.status} remaining=${rem}`);
    const zero = await S.claims.post(`/claims/${calcId}/pay`, { mode: 'partial', amount: '0', method: 'cash' });
    check('سداد جزئي بصفر بيترفض بـ400', zero.status === 400, `status=${zero.status}`);
  }

  const provOptsAll = optionsOf((await S.claims.get('/payments')).text, 'provider');
  let crossProvider = { status: 0 };
  let crossInfo = 'مفيش مطالبات مفتوحة';
  for (const pid of provOptsAll) {
    const other = await S.claims.get(`/payments?provider=${pid}`);
    const otherClaims = checkboxes(other.text, 'claim_ids');
    const wrongProvider = provOptsAll.find((x) => x !== pid);
    if (!otherClaims.length || !wrongProvider) continue;
    crossProvider = await S.claims.post('/payments/batch', {
      provider_id: wrongProvider, claim_ids: [otherClaims[0]], method: 'cash',
    });
    crossInfo = `claim=${otherClaims[0]} own=${pid} sentAs=${wrongProvider} status=${crossProvider.status}`;
    break;
  }
  check('دفعة مجمعة بمطالبة مش تابعة لمقدم الخدمة بتترفض', [400, 404].includes(crossProvider.status), crossInfo);

  group('فحص عميق: صلاحيات الوثائق وعزل القوائم');
  const viewerEmail = 'docsviewer@demo.local';
  if (!hasText(adminUsers.text, viewerEmail)) {
    await S.admin.post('/admin/users', {
      full_name: 'مراجع وثائق', email: viewerEmail, role: 'claims', password: PASSWORD, employee_no: null,
    });
  }
  const usersPage2 = await S.admin.get('/admin/users');
  const viewerRow = usersPage2.text.split('<tr').find((b) => hasText(b, viewerEmail)) || '';
  const viewerId = (viewerRow.match(/\/admin\/users\/(\d+)\/toggle/) || [])[1];
  if (viewerId) {
    await S.admin.post(`/admin/users/${viewerId}/permissions`, {
      perm_documents: 'view', perm_claims: 'view', perm_visits: 'view',
    });
    const viewer = new Sess('docsviewer', viewerEmail, PASSWORD);
    const vlogin = await viewer.login();
    check('دخول حساب «مراجع وثائق» بصلاحية عرض بس', vlogin.ok, `status=${vlogin.status}`);
    const vDocs = await viewer.get('/documents');
    check('حساب عرض بس يقدر يفتح قائمة الوثائق', vDocs.status === 200, `status=${vDocs.status}`);
    const vPost = await viewer.post('/documents', {
      entity_type: 'request', entity_id: myReq || 1, doc_type: 'other', title: 'محاولة إضافة بموديول عرض بس',
    });
    check('حساب عرض بس مايقدرش يضيف مستند (403)', vPost.status === 403, `status=${vPost.status}`);
    const docIdsForReview = uniq(ids(vDocs.text, /action="\/documents\/(\d+)\/status"/g));
    if (docIdsForReview.length) {
      const vReview = await viewer.post(`/documents/${docIdsForReview[0]}/status`, { status: 'accepted' });
      check('حساب عرض بس مايقدرش يراجع مستند (403)', vReview.status === 403, `status=${vReview.status}`);
    }
  }

  const m2Visits = await m2.get('/visits');
  check('مشترك تاني: قائمة الكشوف مافيهاش كشف مش بتاعه', !hasText(m2Visits.text, visitNo || '###'), `status=${m2Visits.status}`);
  const m2Docs = await m2.get('/documents');
  check('مشترك تاني: قائمة الوثائق مافيهاش مستندات غيره', !hasText(m2Docs.text, 'تحليل صورة دم — جولة كسر'), `status=${m2Docs.status}`);
  const m2Preauth = await m2.get('/preauth/1');
  check('مشترك تاني: موافقة مسبقة مش بتاعته بترجع 404', m2Preauth.status === 404, `status=${m2Preauth.status}`);
  const m2Notify = await m2.get('/notifications');
  check('مشترك تاني: إشعاراته مافيهاش إشعارات غيره', !hasText(m2Notify.text, 'تم حساب مطالبتك'), `status=${m2Notify.status}`);

  group('فحص عميق: محادثة المساعد بين المشترك والطبيب');
  const orthoAsst = await S.ortho.get('/assistant');
  const exId = uniq(ids(orthoAsst.text, /\/assistant\/exchanges\/(\d+)\/answer/g))[0];
  check('مساعد الطبيب شايف سؤال المشترك', Boolean(exId), `exchange=${exId || 'مفيش'}`);
  if (exId) {
    const ans = await S.ortho.post(`/assistant/exchanges/${exId}/answer`, {});
    check('الطبيب بيرد على سؤال الكشف', [302, 303].includes(ans.status), `status=${ans.status}`);
    const memberAsst = await S.member.get('/assistant');
    check('رد الطبيب وصل لمحادثة المشترك', hasText(memberAsst.text, 'بخصوص الكشف'), '');
    const m2Answer = await m2.post(`/assistant/exchanges/${exId}/answer`, {});
    const m2Asst = await m2.get('/assistant');
    check('مشترك تاني مايقدرش يرد على محادثة غيره', [302, 303].includes(m2Answer.status) && !hasText(m2Asst.text, 'بخصوص الكشف'), `status=${m2Answer.status}`);
  }

  // ===== 10) ملخص =====
  const failed = results.filter((r) => !r.ok);
  console.log(`\n===== ملخص: ${results.length - failed.length}/${results.length} ناجح، ${failed.length} فاشل =====`);
  if (failed.length) {
    for (const f of failed) console.log(`FAIL [${f.group}] ${f.name} — ${f.info}`);
  }
  console.log(`\nJSON:${JSON.stringify({ base: BASE, total: results.length, failed: failed.length, failures: failed })}`);
}

main().catch((err) => {
  console.error('السكربت وقع:', err);
  process.exit(2);
});
