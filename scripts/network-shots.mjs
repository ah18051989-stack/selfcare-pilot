import { spawn } from 'node:child_process';
import fs from 'node:fs';
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const OUT = '/downloads';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = spawn('/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu',
  '--disable-dev-shm-usage', '--remote-debugging-port=9336', '--user-data-dir=/tmp/chrome-net', 'about:blank'], { stdio: 'ignore' });
async function wsUrl() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const l = await (await fetch('http://127.0.0.1:9336/json/list')).json();
      const p = l.find((t) => t.type === 'page');
      if (p) return p.webSocketDebuggerUrl;
    } catch { /* wait */ }
    await sleep(250);
  }
  throw new Error('no chrome');
}
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const { resolve, reject } = c.pending.get(m.id); c.pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
      }
    };
    return c;
  }
  send(method, params = {}) {
    this.id += 1; const id = this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('timeout ' + method)); } }, 30000);
    });
  }
  async ev(expression) {
    const o = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    return o.result ? o.result.value : null;
  }
  async goto(url, wait = 1300) { await this.send('Page.navigate', { url }); await sleep(wait); }
  async shot(f) {
    const o = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(f, Buffer.from(o.data, 'base64')); return f;
  }
}
const cdp = await CDP.connect(await wsUrl());
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 2400, deviceScaleFactor: 1, mobile: false });
await cdp.goto(`${BASE}/login`, 900);
await cdp.ev(`(() => { const f = document.querySelector('form[action="/login"]');
  f.querySelector('input[name="email"]').value = 'admin@demo.local';
  f.querySelector('input[name="password"]').value = 'Pilot@12345'; f.submit(); return true; })()`);
await sleep(1800);
await cdp.goto(`${BASE}/catalog`, 1400);
const catalogFile = await cdp.shot(`${OUT}/network-dictionary.png`);
const catalogHead = await cdp.ev("(document.querySelector('.advice-card .advice-headline')||{}).innerText || null");
await cdp.goto(`${BASE}/admin/prices`, 1400);
const pharmacyId = await cdp.ev(`(() => { const sel = document.querySelector('select[name="provider"]');
  const o = [...sel.options].find((x) => x.text.includes('صيدليات')) || sel.options[0]; return o.value; })()`);
await cdp.goto(`${BASE}/admin/prices?provider=${pharmacyId}`, 1500);
const pricesFile = await cdp.shot(`${OUT}/network-prices.png`);
const pricesHead = await cdp.ev("(document.querySelector('.advice-card .advice-headline')||{}).innerText || null");
await cdp.goto(`${BASE}/assistant`, 1400);
const svcId = await cdp.ev(`(() => { const sel = document.querySelector('form[action="/assistant/actions/price-compare"] select[name="service_id"]');
  if (!sel) return null; const o = [...sel.options].find((x) => x.text.includes('رنين')) || sel.options[0]; return o.value; })()`);
if (svcId) {
  await cdp.ev(`(() => { const f = document.querySelector('form[action="/assistant/actions/price-compare"]');
    f.querySelector('select[name="service_id"]').value = ${JSON.stringify(svcId)}; f.submit(); return true; })()`);
  await sleep(2000);
}
const chatFile = await cdp.shot(`${OUT}/network-assistant.png`);
const hasCompare = await cdp.ev("document.body.innerText.includes('أقل سعر')");
console.log(JSON.stringify({ catalogFile, catalogHead, pricesFile, pricesHead, chatFile, hasCompare }));
chrome.kill('SIGKILL');
process.exit(0);
