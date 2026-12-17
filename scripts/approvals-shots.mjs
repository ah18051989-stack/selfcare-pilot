// لقطات لمساعد الموافقات: شاشة الطلب بالاقتراح، ومحادثة المساعد بعد الاقتراح.
// التشغيل: BASE_URL=http://127.0.0.1:3100 node scripts/approvals-shots.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const OUT = process.env.OUT_DIR || '/downloads';
const W = Number(process.env.SHOT_W || 1280);
const H = Number(process.env.SHOT_H || 2200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn('/usr/bin/google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--remote-debugging-port=9334', '--user-data-dir=/tmp/chrome-shots', 'about:blank',
], { stdio: 'ignore' });

async function targetWs() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await (await fetch('http://127.0.0.1:9334/json/list')).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* لسه */ }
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
    const out = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(file, Buffer.from(out.data, 'base64'));
    return file;
  }
}

async function main() {
  const cdp = await CDP.connect(await targetWs());
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });

  await cdp.goto(`${BASE}/login`, 900);
  await cdp.evaluate(`(() => {
    const f = document.querySelector('form[action="/login"]');
    f.querySelector('input[name="email"]').value = 'approvals@demo.local';
    f.querySelector('input[name="password"]').value = 'Pilot@12345';
    f.submit(); return true;
  })()`);
  await sleep(1800);

  // قائمة الطلبات المفتوحة
  await cdp.goto(`${BASE}/approvals`, 1200);
  const listFile = await cdp.shot(`${OUT}/approvals-list.png`);
  const firstId = await cdp.evaluate(`(() => {
    const a = [...document.querySelectorAll('a')].map((x) => x.getAttribute('href') || '')
      .find((h) => /^\\/approvals\\/\\d+$/.test(h));
    return a ? a.split('/').pop() : null;
  })()`);
  if (!firstId) throw new Error('مفيش طلب مفتوح في القائمة');

  // شاشة الطلب بالاقتراح
  await cdp.goto(`${BASE}/approvals/${firstId}`, 1500);
  const detailFile = await cdp.shot(`${OUT}/approvals-advice.png`);
  const hasCard = await cdp.evaluate("document.body.innerText.includes('اقتراح المساعد')");

  // حالة تانية: طلب فيه مستند مطلوب (الرنين) → الاقتراح «طلب مستندات»
  await cdp.goto(`${BASE}/approvals`, 1200);
  const mriId = await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('tr')].find((tr) => tr.innerText.includes('رنين'));
    if (!row) return null;
    const a = [...row.querySelectorAll('a')].map((x) => x.getAttribute('href') || '')
      .find((h) => /^\\/approvals\\/\\d+$/.test(h));
    return a ? a.split('/').pop() : null;
  })()`);
  let docsFile = null;
  let docsVerdict = null;
  if (mriId) {
    await cdp.goto(`${BASE}/approvals/${mriId}`, 1500);
    docsFile = await cdp.shot(`${OUT}/approvals-advice-docs.png`);
    docsVerdict = await cdp.evaluate(`(() => {
      const card = document.querySelector('.advice-card');
      if (!card) return null;
      return card.querySelector('.badge') ? card.querySelector('.badge').innerText : null;
    })()`);
  }

  // الاقتراح من المحادثة
  await cdp.goto(`${BASE}/assistant`, 1400);
  await cdp.evaluate(`(() => {
    const form = document.querySelector('form[action="/assistant/actions/advise"]');
    if (!form) return false;
    const sel = form.querySelector('select[name="request_id"]');
    sel.value = ${JSON.stringify(String(firstId))};
    form.submit(); return true;
  })()`);
  await sleep(2000);
  const chatFile = await cdp.shot(`${OUT}/approvals-assistant.png`);
  const hasSteps = await cdp.evaluate("document.body.innerText.includes('الخطوات اللي بنيت عليها')");

  console.log(JSON.stringify({ firstId, mriId, listFile, detailFile, docsFile, docsVerdict, chatFile, hasCard, hasSteps }));
  chrome.kill('SIGKILL');
  process.exit(0);
}

main().catch((err) => { console.error('فشل:', err.message); chrome.kill('SIGKILL'); process.exit(1); });
