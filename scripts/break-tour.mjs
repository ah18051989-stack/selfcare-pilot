// Break tour on the running instance: signs in with every account and runs the critical
// scenarios (encounters and claim batches, pricing and full/partial payment, documents, dispensing, and attempts
// to open another accounts data), and prints a PASS/FAIL report for every step.
//
// Run:
//   BASE_URL=https://selfcare-pilot.onrender.com node scripts/break-tour.mjs
//   BASE_URL=http://127.0.0.1:3000 node scripts/break-tour.mjs
//
// Note: the script writes demo data to the instance you run it against (requests, claims, documents, dispenses).
// Never run it against a database holding real data.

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

// Reads a number from the account table: <td>label…</td><td class="num">1,234.00 EGP</td>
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
  console.log(`Break tour against ${BASE}`);

  const health = await new Sess('anon').raw('GET', '/healthz');
  check('healthz returns 200 and reports the version', health.status === 200, `status=${health.status} ${health.text.slice(0, 80)}`);

  // ===== 1) Sign-in =====
  group('Sign-in for every account');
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
    check(`sign-in ${email}`, out.ok && out.status === 200, `status=${out.status}`);
    S[key] = s;
  }

  const anon = new Sess('anon');
  const anonMember = await anon.get('/member');
  check('signed out: /member redirects to sign-in', [302, 303].includes(anonMember.status) && hasText(anonMember.location, '/login'), `status=${anonMember.status} loc=${anonMember.location}`);

  // ===== 2) A second member account (data isolation) =====
  group('create a second member from the admin screen');
  const m2email = 'member2@demo.local';
  const adminUsers = await S.admin.get('/admin/users');
  check('the administrator opens the users screen', adminUsers.status === 200);
  if (!hasText(adminUsers.text, m2email)) {
    const created = await S.admin.post('/admin/users', {
      full_name: 'Sally Fouad', email: m2email, role: 'member', password: PASSWORD, employee_no: 'EMP-2002',
    });
    check('create the second member', [302, 303].includes(created.status), `status=${created.status}`);
  } else {
    check('create the second member (already exists)', true);
  }
  const m2 = new Sess('member2', m2email, PASSWORD);
  const m2login = await m2.login();
  check('sign in as the second member', m2login.ok, `status=${m2login.status}`);

  // ===== 3) Encounter + claim batch from the UI =====
  group('encounter and claim batch (Dr. Ahmed Samir)');
  const visitNew = await S.ortho.get('/visits/new');
  check('open the new encounter screen', visitNew.status === 200);
  const members = optionsOf(visitNew.text, 'member_id');
  const svcIds = checkboxes(visitNew.text, 'service_ids');
  check('the encounter screen lists members and services', members.length > 0 && svcIds.length > 0, `members=${members.length} services=${svcIds.length}`);

  const memberOpt = members[0];
  const visitCreate = await S.ortho.post('/visits', {
    member_id: memberOpt,
    visit_date: today(),
    complaint: 'Headache and general follow-up — break tour',
    diagnosis: 'Mild tension headache',
    plan: 'Labs and a follow-up consultation',
    service_ids: svcIds.slice(0, 2),
  });
  const visitLoc = visitCreate.location || '';
  const visitId = (visitLoc.match(/\/visits\/(\d+)/) || [])[1];
  check('create an encounter with two services', [302, 303].includes(visitCreate.status) && visitId, `status=${visitCreate.status} loc=${visitLoc}`);

  let visitPage = visitId ? await S.ortho.get(`/visits/${visitId}`) : { status: 0, text: '' };
  check('the encounter page opens', visitPage.status === 200, `status=${visitPage.status}`);
  const visitNo = (visitPage.text.match(/VIS-\d{4}-\d{4}/) || [])[0];
  check('the encounter has a VIS code', Boolean(visitNo), visitNo || 'none');
  const svcCodes = uniq(ids(visitPage.text, /(SVC-\d{4}-\d{4})/g));
  check('every service on the encounter has an SVC code', svcCodes.length >= 2, svcCodes.join(', '));

  const addSvc = svcIds.length > 2
    ? await S.ortho.post(`/visits/${visitId}/services`, { service_id: svcIds[2], note: 'Additional service from the break tour' })
    : { status: 0, location: '' };
  check('add a service to an existing encounter', [302, 303].includes(addSvc.status), `status=${addSvc.status}`);
  visitPage = visitId ? await S.ortho.get(`/visits/${visitId}`) : { text: '' };
  check('the additional service appeared with a code', uniq(ids(visitPage.text, /(SVC-\d{4}-\d{4})/g)).length >= 3, '');

  const batchesPage = await S.ortho.get('/batches');
  check('the claim batch screen opens', batchesPage.status === 200);
  const pendingClaims = checkboxes(batchesPage.text, 'claim_ids');
  check('there are services ready for a batch', pendingClaims.length > 0, `count=${pendingClaims.length}`);

  const batchPost = pendingClaims.length
    ? await S.ortho.post('/batches', { claim_ids: pendingClaims, note: 'Break tour batch' })
    : { status: 0, location: '' };
  check('submit the batch', [302, 303].includes(batchPost.status), `status=${batchPost.status}`);

  const batchesAfter = await S.ortho.get('/batches');
  const batchNo = (batchesAfter.text.match(/BT-\d{4}-\d{4}/) || [])[0];
  check('the batch has a BT number', Boolean(batchNo), batchNo || 'none');
  const invoiceNos = uniq(ids(batchesAfter.text, new RegExp(`(${batchNo}-\\d{2})`, 'g')));
  check('every service in the batch has an invoice number', invoiceNos.length >= 1, invoiceNos.slice(0, 4).join(', '));

  const pendingAfter = checkboxes(batchesAfter.text, 'claim_ids');
  check('submitted services left the pending list', !pendingClaims.some((c) => pendingAfter.includes(c)), `before=${pendingClaims.length} after=${pendingAfter.length}`);

  // The encounter code and service code links open their pages
  if (visitNo) {
    const byVisitCode = await S.ortho.get(`/v/${visitNo}`);
    check('the encounter code link opens the encounter', [200, 303].includes(byVisitCode.status), `status=${byVisitCode.status}`);
  }
  if (svcCodes.length) {
    const bySvcCode = await S.ortho.get(`/s/${svcCodes[0]}`);
    check('the service code link opens the service', [200, 303].includes(bySvcCode.status), `status=${bySvcCode.status}`);
  }

  // ===== 4) Pricing and payment (full and partial) =====
  group('Claim pricing + partial payment + full payment');
  const receivedList = await S.claims.get('/claims?tab=received');
  check('the claims screen opens (awaiting pricing)', receivedList.status === 200);
  const receivedIds = uniq(ids(receivedList.text, /\/claims\/(\d+)"/g));
  const target = receivedIds[0];
  check('there is a claim awaiting pricing', Boolean(target), `claim=${target || 'none'}`);

  if (target) {
    const detail = await S.claims.get(`/claims/${target}`);
    check('the claim page opens', detail.status === 200);
    const claimNo = (detail.text.match(/CLM-\d{4}-\d{4}/) || [])[0];
    const calc = await S.claims.post(`/claims/${target}/calculate`, { invoice_no: 'INV-TOUR-1', invoice_amount: '5000' });
    check('price the claim', [302, 303].includes(calc.status), `status=${calc.status} ${calc.text.slice(0, 120)}`);

    const afterCalc = await S.claims.get(`/claims/${target}`);
    const invoice = money(afterCalc.text, 'Invoice amount');
    const billable = money(afterCalc.text, 'Calculated on the contract price');
    const discount = money(afterCalc.text, 'Contract discount');
    const admin = money(afterCalc.text, 'Admin fee');
    const share = money(afterCalc.text, 'Patient share');
    const net = money(afterCalc.text, 'Net payable');
    check('the claim is priced (status calculated)', hasText(afterCalc.text, 'Calculated'));
    const mathOk = invoice === 500000 && billable !== null && net !== null && admin !== null && share !== null
      && billable === Math.min(invoice, billable)
      && discount === invoice - billable
      && net === Math.max(0, billable - admin - share);
    check('the claim calculation is consistent (calculated − admin − share = net)', mathOk,
      `invoice=${invoice} billable=${billable} discount=${discount} admin=${admin} share=${share} net=${net}`);
    const capOk = share !== null && share <= 1500000;
    check('the patient share is sensible', capOk, `share=${share}`);

    const partial = Math.floor((net || 0) / 2);
    const payPartial = await S.claims.post(`/claims/${target}/pay`, { mode: 'partial', amount: (partial / 100).toFixed(2), method: 'bank_transfer', reference: 'TRF-TOUR-P' });
    check('Partial payment', [302, 303].includes(payPartial.status), `status=${payPartial.status} ${payPartial.text.slice(0, 100)}`);
    const afterPartial = await S.claims.get(`/claims/${target}`);
    check('the claim status became partially paid', hasText(afterPartial.text, 'Partially paid'));
    const paidAfterPartial = money(afterPartial.text, 'Paid');
    const remainingAfterPartial = money(afterPartial.text, 'Remaining');
    check('paid and remaining after the partial payment are correct', paidAfterPartial === partial && remainingAfterPartial === (net - partial),
      `paid=${paidAfterPartial} remaining=${remainingAfterPartial} expected_paid=${partial}`);

    const payFull = await S.claims.post(`/claims/${target}/pay`, { mode: 'full', method: 'cash', reference: 'CASH-TOUR' });
    check('pay the full remainder', [302, 303].includes(payFull.status), `status=${payFull.status}`);
    const afterFull = await S.claims.get(`/claims/${target}`);
    check('the claim is fully paid', hasText(afterFull.text, 'Fully paid'));
    check('the remainder is zero', money(afterFull.text, 'Remaining') === 0, `remaining=${money(afterFull.text, 'Remaining')}`);

    const payAgain = await S.claims.post(`/claims/${target}/pay`, { mode: 'full', method: 'cash' });
    check('a second payment after full payment is blocked', payAgain.status === 409, `status=${payAgain.status}`);
    const calcAgain = await S.claims.post(`/claims/${target}/calculate`, { invoice_no: 'INV-TOUR-2', invoice_amount: '100' });
    check('re-pricing after payment is blocked', calcAgain.status === 409, `status=${calcAgain.status}`);

    // A batch payment at provider level
    const payPage = await S.claims.get('/payments');
    check('the payments screen opens', payPage.status === 200);
    const provOpts = optionsOf(payPage.text, 'provider');
    let batchOk = false;
    let batchInfo = 'none open claims';
    for (const pid of provOpts.slice(0, 8)) {
      const due = await S.claims.get(`/payments?provider=${pid}`);
      const openIds = checkboxes(due.text, 'claim_ids');
      if (!openIds.length) continue;
      const pay = await S.claims.post('/payments/batch', {
        provider_id: pid, claim_ids: openIds, method: 'bank_transfer', reference: 'TRF-BATCH-TOUR', note: 'Break tour payment',
      });
      batchOk = [302, 303].includes(pay.status);
      batchInfo = `provider=${pid} claims=${openIds.length} status=${pay.status}`;
      if (batchOk) {
        const batchPage = await S.claims.get(pay.location || '/payments');
        check('the batch page opens and shows a PAY number', batchPage.status === 200 && hasText(batchPage.text, 'PAY-'), `status=${batchPage.status}`);
      }
      break;
    }
    check('record a batch payment for a provider', batchOk, batchInfo);

    // CSRF
    const noCsrf = await S.claims.post(`/claims/${target}/pay`, { mode: 'full', method: 'cash' }, { csrf: false });
    check('POST without CSRF is blocked', noCsrf.status === 403, `status=${noCsrf.status}`);
  }

  // ===== 5) Documents =====
  group('upload, request and review a document');
  const memberHome = await S.member.get('/member');
  check('the member home page opens', memberHome.status === 200);
  const myReqIds = uniq(ids(memberHome.text, /\/member\/requests\/(\d+)/g));
  const myReq = myReqIds[0];
  check('the member has requests', Boolean(myReq), `request=${myReq || 'none'}`);

  if (myReq) {
    const upload = await S.member.post('/documents', {
      entity_type: 'request', entity_id: myReq, doc_type: 'lab_result',
      title: 'Blood count — break tour', reference: 'DOC-TOUR-1', note: 'Uploaded by the break tour',
      back: `/member/requests/${myReq}`,
    });
    check('the member uploads a document on their request', [302, 303].includes(upload.status), `status=${upload.status} ${upload.text.slice(0, 120)}`);

    const reqPage = await S.member.get(`/member/requests/${myReq}`);
    check('the document appears on the request as received', hasText(reqPage.text, 'Blood count — break tour') && hasText(reqPage.text, 'Received'));

    const requestDoc = await S.approvals.post('/documents', {
      entity_type: 'request', entity_id: myReq, doc_type: 'medical_report',
      title: 'Doctor report — break tour', note: 'Requested before the decision', as_request: '1',
      back: `/approvals/${myReq}`,
    });
    check('Approvals requests a document from the member', [302, 303].includes(requestDoc.status), `status=${requestDoc.status}`);

    const reqPage2 = await S.member.get(`/member/requests/${myReq}`);
    check('the member sees the requested document', hasText(reqPage2.text, 'Doctor report — break tour') && hasText(reqPage2.text, 'Requested'));

    const docIds = uniq(ids(reqPage2.text, /action="\/documents\/(\d+)\/status"/g));
    const docsList = await S.approvals.get('/documents');
    const allDocIds = uniq(ids(docsList.text, /action="\/documents\/(\d+)\/status"/g));
    const acceptId = allDocIds[0] || docIds[0];
    check('Approvals sees documents to review', Boolean(acceptId), `doc=${acceptId || 'none'}`);
    if (acceptId) {
      const accept = await S.approvals.post(`/documents/${acceptId}/status`, { status: 'accepted', back: '/documents' });
      check('accept the document', [302, 303].includes(accept.status), `status=${accept.status}`);
    }

    const uploadOther = await m2.post('/documents', {
      entity_type: 'request', entity_id: myReq, doc_type: 'other', title: 'attempt to upload on another accounts request',
    });
    check('the second member cannot upload on another member request', uploadOther.status === 404, `status=${uploadOther.status}`);
  }

  // ===== 6) Drug dispensing =====
  group('dispense drugs from the pharmacy portal');
  const dispNew = await S.pharmacy.get('/dispense/new?member=EMP-1001');
  check('the dispense screen opens with the member code', dispNew.status === 200 && hasText(dispNew.text, 'EMP-1001'), `status=${dispNew.status}`);
  const drugIds = uniq(ids(dispNew.text, /name="drug_ids" value="(\d+)"/g));
  check('the drug catalog is visible on the screen', drugIds.length > 0, `drugs=${drugIds.length}`);

  const wrongCode = await S.pharmacy.post('/dispense', {
    member_code: 'EMP-9999', drug_ids: drugIds[0] || '1', [`dose_${drugIds[0] || 1}`]: '1', [`times_${drugIds[0] || 1}`]: '1', [`days_${drugIds[0] || 1}`]: '30',
  });
  const wrongMsg = (wrongCode.text.match(/flash flash-\w+">([^<]+)</) || [])[1] || '';
  check('a wrong member code returns 400 with a clear message (not 404)', wrongCode.status === 400 && hasText(wrongCode.text, 'Member code'),
    `status=${wrongCode.status} msg=${wrongMsg.slice(0, 60)}`);

  if (drugIds.length) {
    const pick = drugIds[drugIds.length - 1];
    const disp = await S.pharmacy.post('/dispense', {
      member_code: 'EMP-1001', drug_ids: pick, [`dose_${pick}`]: '1', [`times_${pick}`]: '2', [`days_${pick}`]: '10',
      note: 'Break tour dispense', confirm_recent: '1',
    });
    check('dispense a drug to a member with a valid code', [302, 303].includes(disp.status), `status=${disp.status} ${disp.text.slice(0, 160)}`);
    if ([302, 303].includes(disp.status)) {
      const receipt = await S.pharmacy.get(disp.location || '/dispense');
      check('the dispense receipt opens and shows a DSP code', receipt.status === 200 && hasText(receipt.text, 'DSP-'), `status=${receipt.status}`);
    }
  }

  // ===== 7) Attempts to open another accounts data =====
  group('data isolation: attempts to open another accounts data');
  const memberReqPage = await S.member.get(`/member/requests/${myReq}`);
  const memberClaimNos = uniq(ids(memberReqPage.text, /(CLM-\d{4}-\d{4})/g));
  const otherRequest = await m2.get(`/member/requests/${myReq}`);
  check('second member: another member request returns 404', otherRequest.status === 404, `status=${otherRequest.status}`);
  const otherClaimPage = await m2.get('/member/claims');
  const leaks = memberClaimNos.filter((no) => hasText(otherClaimPage.text, no));
  check('second member: cannot see another member claims', otherClaimPage.status === 200 && leaks.length === 0, `leaks=${leaks.join(',') || 'none'}`);

  const hospitalVisits = await S.hospital.get('/visits');
  const hospitalVisitId = uniq(ids(hospitalVisits.text, /\/visits\/(\d+)"/g))[0];
  const memberOnVisit = await m2.get(`/visits/${hospitalVisitId || 1}`);
  check('second member: another member encounter returns 404', memberOnVisit.status === 404, `status=${memberOnVisit.status} visit=${hospitalVisitId}`);
  const internalOnVisit = await S.internal.get(`/visits/${hospitalVisitId || 1}`);
  check('another provider: an encounter that is not theirs returns 404', internalOnVisit.status === 404, `status=${internalOnVisit.status}`);

  const memberThreads = await S.member.get('/assistant');
  const memberThreadId = uniq(ids(memberThreads.text, /\/assistant\?thread=(\d+)/g))[0];
  const memberThreadBody = 'Send the MRI results to the doctor';
  const otherThread = await m2.get(`/assistant?thread=${memberThreadId || 1}`);
  check('second member: another account conversation content is not shown',
    otherThread.status === 200 && !hasText(otherThread.text, memberThreadBody), `status=${otherThread.status}`);

  const postOtherThread = await m2.post('/assistant/message', { thread_id: memberThreadId || 1, body: 'attempt to write in another accounts conversation' });
  check('second member: cannot write in another account conversation', postOtherThread.status === 404, `status=${postOtherThread.status}`);

  // The member@demo.local account id from the admin screen (to try messaging another member account)
  const memberRow = (adminUsers.text.split('<tr').find((b) => hasText(b, 'member@demo.local')) || '');
  const memberId = (memberRow.match(/\/admin\/users\/(\d+)\/toggle/) || [])[1] || '4';
  const sendToOtherMember = await m2.post('/assistant/actions/send', {
    peer_user_id: memberId, body: 'a message from a second member account to the first member',
  });
  check('a member cannot message another member account from the assistant', [400, 403, 404].includes(sendToOtherMember.status),
    `status=${sendToOtherMember.status}`);

  const answerMissing = await m2.post('/assistant/exchanges/999999/answer', {});
  check('a missing assistant conversation returns 404 not 500', answerMissing.status === 404, `status=${answerMissing.status}`);

  const dispList = await S.pharmacy.get('/dispense');
  const dispId = uniq(ids(dispList.text, /\/dispense\/(\d+)"/g))[0];
  const otherDisp = await m2.get(`/dispense/${dispId || 1}`);
  check('second member: another member dispense returns 404', otherDisp.status === 404, `status=${otherDisp.status}`);

  const codeForOther = svcCodes[0];
  const svcByOther = await m2.get(`/s/${codeForOther}`);
  check('second member: a service code that is not theirs returns 404', svcByOther.status === 404, `status=${svcByOther.status}`);

  const hospitalReqIds = uniq(ids((await S.hospital.get('/portal/requests')).text, /\/portal\/requests\/(\d+)"/g));
  const portalOther = await S.internal.get(`/portal/requests/${hospitalReqIds[0] || 1}`);
  check('another provider: a request that is not theirs in the portal returns 404', portalOther.status === 404, `status=${portalOther.status}`);

  const hospitalClaims = uniq(ids((await S.hospital.get('/portal/claims')).text, /\/portal\/claims\/(\d+)"/g));
  const claimOther = await S.internal.get(`/portal/claims/${hospitalClaims[0] || 1}`);
  check('another provider: a claim that is not theirs in the portal returns 404', claimOther.status === 404, `status=${claimOther.status}`);

  const crossBatch = await S.internal.post('/batches', { claim_ids: hospitalClaims.slice(0, 2) });
  check('a provider cannot submit a batch with another provider claims', crossBatch.status === 400, `status=${crossBatch.status}`);

  const adminOnMember = await S.admin.get(`/member/requests/${myReq}`);
  check('the administrator cannot open the member portal', adminOnMember.status === 403, `status=${adminOnMember.status}`);

  // ===== 8) Assistant =====
  group('account assistant');
  const asstHome = await S.member.get('/assistant');
  check('the assistant page opens for the member', asstHome.status === 200);
  const summaryMsg = await S.member.post('/assistant/message', { body: 'account summary' });
  check('the assistant answers "account summary"', [302, 303].includes(summaryMsg.status), `status=${summaryMsg.status}`);
  const asstAfter = await S.member.get('/assistant');
  check('the reply appears in the conversation', hasText(asstAfter.text, 'open request') || hasText(asstAfter.text, 'claim'), '');

  const rulesMsg = await S.member.post('/assistant/message', { body: 'rules for RAD-MRI' });
  const asstRules = await S.member.get('/assistant');
  check('the assistant answers with the service rules and documents', hasText(asstRules.text, 'Pre-approval') && hasText(asstRules.text, 'Required documents'));

  const peerTargets = optionsOf(asstHome.text, 'peer_user_id');
  const sendPeer = peerTargets.length
    ? await S.member.post('/assistant/actions/send', { peer_user_id: peerTargets[0], body: 'Send the lab results to the doctor', entity_id: myReq })
    : { status: 0 };
  check('send a message to the provider assistant', [302, 303].includes(sendPeer.status), `status=${sendPeer.status}`);

  const bookAppt = await S.member.post('/assistant/actions/appointment', {
    provider_id: optionsOf(asstHome.text, 'provider_id')[0] || 1, date: today(), time: '10:30', note: 'Break tour appointment',
  });
  check('book an appointment from the assistant', [302, 303].includes(bookAppt.status), `status=${bookAppt.status}`);

  const askResults = await S.member.post('/assistant/ask-results', { visit_code: visitNo || 'VIS-0000-0000', question: 'What is the lab result?' });
  check('asking the doctor assistant about an encounter (encounter code) is accepted', [302, 303].includes(askResults.status), `status=${askResults.status}`);

  // ===== 9) Deep check: batch eligibility, payment limits, document permissions, list isolation =====
  group('deep check: batch eligibility and payment limits');
  const providerKeys = ['ortho', 'internal', 'hospital', 'pharmacy'];
  const allPending = [];
  for (const key of providerKeys) {
    const page = await S[key].get('/batches');
    if (page.status === 200) allPending.push(...checkboxes(page.text, 'claim_ids'));
  }
  const rejectedList = await S.claims.get('/claims?tab=rejected');
  const rejectedIds = uniq(ids(rejectedList.text, /\/claims\/(\d+)"/g));
  const paidInPending = rejectedIds.filter((r) => allPending.includes(r));
  check('a rejected claim does not appear as ready for a batch', paidInPending.length === 0, `rejectedInPending=${paidInPending.join(',') || 'none'}`);

  const calculatedList = await S.claims.get('/claims?tab=calculated');
  const calcId = uniq(ids(calculatedList.text, /\/claims\/(\d+)"/g))[0];
  if (calcId) {
    const calcPage = await S.claims.get(`/claims/${calcId}`);
    const rem = money(calcPage.text, 'Remaining');
    const tooMuch = await S.claims.post(`/claims/${calcId}/pay`, { mode: 'partial', amount: (((rem || 0) + 10000) / 100).toFixed(2), method: 'cash' });
    check('a partial payment above the remainder is rejected with 400', tooMuch.status === 400, `status=${tooMuch.status} remaining=${rem}`);
    const zero = await S.claims.post(`/claims/${calcId}/pay`, { mode: 'partial', amount: '0', method: 'cash' });
    check('a zero partial payment is rejected with 400', zero.status === 400, `status=${zero.status}`);
  }

  const provOptsAll = optionsOf((await S.claims.get('/payments')).text, 'provider');
  let crossProvider = { status: 0 };
  let crossInfo = 'none open claims';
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
  check('a batch with a claim from another provider is rejected', [400, 404].includes(crossProvider.status), crossInfo);

  group('deep check: document permissions and list isolation');
  const viewerEmail = 'docsviewer@demo.local';
  if (!hasText(adminUsers.text, viewerEmail)) {
    await S.admin.post('/admin/users', {
      full_name: 'Documents reviewer', email: viewerEmail, role: 'claims', password: PASSWORD, employee_no: null,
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
    check('sign in as a documents reviewer with view-only permission', vlogin.ok, `status=${vlogin.status}`);
    const vDocs = await viewer.get('/documents');
    check('a view-only account can open the documents list', vDocs.status === 200, `status=${vDocs.status}`);
    const vPost = await viewer.post('/documents', {
      entity_type: 'request', entity_id: myReq || 1, doc_type: 'other', title: 'attempt to add with a view-only module',
    });
    check('a view-only account cannot add a document (403)', vPost.status === 403, `status=${vPost.status}`);
    const docIdsForReview = uniq(ids(vDocs.text, /action="\/documents\/(\d+)\/status"/g));
    if (docIdsForReview.length) {
      const vReview = await viewer.post(`/documents/${docIdsForReview[0]}/status`, { status: 'accepted' });
      check('a view-only account cannot review a document (403)', vReview.status === 403, `status=${vReview.status}`);
    }
  }

  const m2Visits = await m2.get('/visits');
  check('second member: the encounter list holds no other member encounter', !hasText(m2Visits.text, visitNo || '###'), `status=${m2Visits.status}`);
  const m2Docs = await m2.get('/documents');
  check('second member: the documents list holds no other member documents', !hasText(m2Docs.text, 'Blood count — break tour'), `status=${m2Docs.status}`);
  const m2Preauth = await m2.get('/preauth/1');
  check('second member: a pre-approval that is not theirs returns 404', m2Preauth.status === 404, `status=${m2Preauth.status}`);
  const m2Notify = await m2.get('/notifications');
  check('second member: notifications hold no other member notifications', !hasText(m2Notify.text, 'Your claim'), `status=${m2Notify.status}`);

  group('deep check: the assistant conversation between member and doctor');
  const orthoAsst = await S.ortho.get('/assistant');
  const exId = uniq(ids(orthoAsst.text, /\/assistant\/exchanges\/(\d+)\/answer/g))[0];
  check('the doctor assistant sees the member question', Boolean(exId), `exchange=${exId || 'none'}`);
  if (exId) {
    const ans = await S.ortho.post(`/assistant/exchanges/${exId}/answer`, {});
    check('the doctor answers the encounter question', [302, 303].includes(ans.status), `status=${ans.status}`);
    const memberAsst = await S.member.get('/assistant');
    check('the doctor reply reached the member conversation', hasText(memberAsst.text, 'encounter'), '');
    const m2Answer = await m2.post(`/assistant/exchanges/${exId}/answer`, {});
    const m2Asst = await m2.get('/assistant');
    check('the second member cannot answer another account conversation', [302, 303].includes(m2Answer.status) && !hasText(m2Asst.text, 'question about encounter'), `status=${m2Answer.status}`);
  }

  // ===== 10) Summary =====
  const failed = results.filter((r) => !r.ok);
  console.log(`\n===== Summary: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed =====`);
  if (failed.length) {
    for (const f of failed) console.log(`FAIL [${f.group}] ${f.name} — ${f.info}`);
  }
  console.log(`\nJSON:${JSON.stringify({ base: BASE, total: results.length, failed: failed.length, failures: failed })}`);
}

main().catch((err) => {
  console.error('script crashed:', err);
  process.exit(2);
});
