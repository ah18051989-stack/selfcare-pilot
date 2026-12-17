// لقطات لمساعد الكليمز: شاشة المطالبة بالاقتراح، شاشة الدفع بالدفعة المجمعة، ومحادثة المساعد.
// التشغيل: BASE_URL=http://127.0.0.1:3100 node scripts/claims-shots.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const OUT = process.env.OUT_DIR || '/downloads';
const W = Number(process.env.SHOT_W || 1280);
const H = Number(process.env.SHOT_H || 2400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn('/usr/bin/google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--remote-debugging-port=9335', '--user-data-dir=/tmp/chrome-claims', 'about:blank',
], { stdio: 'ignore' });

async function targetWs() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await (await fetch('http://127.0.0.1:9335/json/list')).json();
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

  async goto(url, waitMs = 1300) {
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
    f.querySelector('input[name="email"]').value = 'claims@demo.local';
    f.querySelector('input[name="password"]').value = 'Pilot@12345';
    f.submit(); return true;
  })()`);
  await sleep(1800);

  // مطالبة محسوبة (الاقتراح جاهز للتسعير)
  await cdp.goto(`${BASE}/claims?tab=calculated`, 1300);
  const claimId = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('tr')];
    const withVisit = rows.find((r) => /VIS-\\d{4}-\\d{4}/.test(r.innerText));
    const pick = (row) => {
      const a = [...row.querySelectorAll('a')].map((x) => x.getAttribute('href') || '')
        .find((h) => /^\\/claims\\/\\d+$/.test(h));
      return a ? a.split('/').pop() : null;
    };
    if (withVisit) return pick(withVisit);
    const a = [...document.querySelectorAll('a')].map((x) => x.getAttribute('href') || '')
      .find((h) => /^\\/claims\\/\\d+$/.test(h));
    return a ? a.split('/').pop() : null;
  })()`);
  if (!claimId) throw new Error('مفيش مطالبة محسوبة');
  await cdp.goto(`${BASE}/claims/${claimId}`, 1500);
  const claimFile = await cdp.shot(`${OUT}/claims-advice.png`);
  const claimHeadline = await cdp.evaluate(`(() => {
    const c = document.querySelector('.advice-card .advice-headline');
    return c ? c.innerText : null;
  })()`);

  // شاشة الدفع لمقدم خدمة عليه مستحقات
  await cdp.goto(`${BASE}/assistant`, 1400);
  const provider = await cdp.evaluate(`(() => {
    const sel = document.querySelector('form[action="/assistant/actions/batch-advise"] select[name="provider_id"]');
    if (!sel) return null;
    const opt = [...sel.options].find((o) => o.text.includes('النيل')) || sel.options[0];
    return { id: opt.value, text: opt.text };
  })()`);
  let batchFile = null;
  let batchHeadline = null;
  if (provider) {
    await cdp.goto(`${BASE}/payments?provider=${provider.id}`, 1500);
    batchFile = await cdp.shot(`${OUT}/claims-batch-advice.png`);
    batchHeadline = await cdp.evaluate(`(() => {
      const c = document.querySelector('.advice-card .advice-headline');
      return c ? c.innerText : null;
    })()`);
  }

  // المحادثة: اقتراح تسعير + تجهيز دفعة
  await cdp.goto(`${BASE}/assistant`, 1400);
  await cdp.evaluate(`(() => {
    const f = document.querySelector('form[action="/assistant/actions/price-advise"]');
    if (!f) return false;
    f.querySelector('select[name="claim_id"]').value = ${JSON.stringify(String(claimId))};
    f.submit(); return true;
  })()`);
  await sleep(1800);
  await cdp.evaluate(`(() => {
    const f = document.querySelector('form[action="/assistant/actions/batch-advise"]');
    if (!f) return false;
    const sel = f.querySelector('select[name="provider_id"]');
    const opt = [...sel.options].find((o) => o.text.includes('النيل')) || sel.options[0];
    sel.value = opt.value;
    f.submit(); return true;
  })()`);
  await sleep(2000);
  const chatFile = await cdp.shot(`${OUT}/claims-assistant.png`);
  const hasBatch = await cdp.evaluate("document.body.innerText.includes('مستبعد وليه')");

  console.log(JSON.stringify({ claimId, claimFile, claimHeadline, provider, batchFile, batchHeadline, chatFile, hasBatch }));
  chrome.kill('SIGKILL');
  process.exit(0);
}

main().catch((err) => { console.error('فشل:', err.message); chrome.kill('SIGKILL'); process.exit(1); });
