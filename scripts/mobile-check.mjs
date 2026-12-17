// فحص العرض على موبايل: بيفتح كروم هيدلس بمقاس موبايل (390×844)، بيدخل بالحسابات،
// وبيمر على الصفحات المهمة: بيقيس الفايض الأفقي (overflow) وبياخد لقطة لكل صفحة.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const BASE = process.env.BASE_URL || 'https://selfcare-pilot.onrender.com';
const OUT = process.env.OUT_DIR || '/downloads';
const PASSWORD = 'Pilot@12345';
const PROVIDER_PASSWORD = 'Provider@2026';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn('/usr/bin/google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--remote-debugging-port=9333', '--user-data-dir=/tmp/chrome-mobile', 'about:blank',
], { stdio: 'ignore' });

async function targetWs() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch('http://127.0.0.1:9333/json/list');
      const list = await res.json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* لسه بيقوم */ }
    await sleep(250);
  }
  throw new Error('كروم ماقامش');
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = new CDP(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && cdp.pending.has(msg.id)) {
        const { resolve, reject } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
      }
    };
    return cdp;
  }

  send(method, params = {}) {
    this.id += 1;
    const id = this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('timeout ' + method)); } }, 30000);
    });
  }

  async evaluate(expression) {
    const out = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    return out.result ? out.result.value : null;
  }

  async goto(url, waitMs = 1200) {
    await this.send('Page.navigate', { url });
    await sleep(waitMs);
  }

  async shot(file) {
    const out = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(file, Buffer.from(out.data, 'base64'));
  }
}

const PAGES = [
  { account: 'member', path: '/member', name: 'member-dashboard' },
  { account: 'member', path: '/member/requests', name: 'member-requests' },
  { account: 'member', path: '/member/claims', name: 'member-claims' },
  { account: 'member', path: '/visits', name: 'member-visits' },
  { account: 'member', path: '/assistant', name: 'member-assistant' },
  { account: 'member', path: '/documents', name: 'member-documents' },
  { account: 'claims', path: '/claims', name: 'claims-list' },
  { account: 'claims', path: '/payments', name: 'claims-payments' },
  { account: 'approvals', path: '/approvals', name: 'approvals-list' },
  { account: 'approvals', path: '/preauth', name: 'approvals-preauth' },
  { account: 'hospital', path: '/portal', name: 'provider-portal' },
  { account: 'hospital', path: '/batches', name: 'provider-batches' },
  { account: 'hospital', path: '/portal/prices', name: 'provider-prices' },
  { account: 'pharmacy', path: '/dispense/new?member=EMP-1001', name: 'pharmacy-dispense' },
  { account: 'admin', path: '/admin', name: 'admin-overview' },
  { account: 'admin', path: '/admin/users', name: 'admin-users' },
];

const ACCOUNTS = {
  member: ['member@demo.local', PASSWORD],
  claims: ['claims@demo.local', PASSWORD],
  approvals: ['approvals@demo.local', PASSWORD],
  hospital: ['hospital@demo.local', PROVIDER_PASSWORD],
  pharmacy: ['pharmacy@demo.local', PROVIDER_PASSWORD],
  admin: ['admin@demo.local', PASSWORD],
};

const results = [];
const findings = [];

async function login(cdp, email, password) {
  await cdp.goto(`${BASE}/login`, 900);
  await cdp.evaluate(`(() => {
    const f = document.querySelector('form[action="/login"]');
    f.querySelector('input[name="email"]').value = ${JSON.stringify(email)};
    f.querySelector('input[name="password"]').value = ${JSON.stringify(password)};
    f.submit();
    return true;
  })()`);
  await sleep(1600);
  return cdp.evaluate('location.pathname');
}

async function measure(cdp, name) {
  const data = await cdp.evaluate(`(() => {
    const doc = document.documentElement;
    const overflow = doc.scrollWidth - window.innerWidth;
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
      .slice(0, 5)
      .map((el) => (el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : '')).slice(0, 60));
    const toggle = document.querySelector('[data-nav-toggle]');
    const small = [...document.querySelectorAll('table')].some((t) => t.getBoundingClientRect().width > window.innerWidth);
    return {
      url: location.pathname + location.search,
      title: document.title,
      overflow, wide, tablesWiderThanScreen: small,
      navToggleVisible: toggle ? getComputedStyle(toggle).display !== 'none' : false,
      scrollWidth: doc.scrollWidth, innerWidth: window.innerWidth,
    };
  })()`);
  return data;
}

async function main() {
  const ws = await targetWs();
  const cdp = await CDP.connect(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  let current = '';
  for (const p of PAGES) {
    const [email, pass] = ACCOUNTS[p.account];
    if (current !== p.account) {
      const landed = await login(cdp, email, pass);
      current = p.account;
      if (!String(landed || '').startsWith('/')) findings.push(`دخول ${p.account} فشل (${landed})`);
    }
    await cdp.goto(`${BASE}${p.path}`, 1400);
    const m = await measure(cdp, p.name);
    const file = `${OUT}/mobile-${p.name}.png`;
    await cdp.shot(file);
    results.push({ ...m, name: p.name, file });
    console.log(`${m.overflow > 0 ? 'OVERFLOW' : 'ok'} ${p.name} ${m.url} overflow=${m.overflow} navToggle=${m.navToggleVisible} wideTables=${m.tablesWiderThanScreen} ${m.wide.join(',')}`);
  }

  fs.writeFileSync('/tmp/mobile-report.json', JSON.stringify({ base: BASE, results, findings }, null, 2));
  console.log('report: /tmp/mobile-report.json');
  chrome.kill('SIGKILL');
  process.exit(0);
}

main().catch((err) => { console.error('فشل:', err.message); chrome.kill('SIGKILL'); process.exit(1); });
