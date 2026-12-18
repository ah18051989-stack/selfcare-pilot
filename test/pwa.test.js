import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const PASSWORD = 'Pilot@12345';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: PASSWORD });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

test('PWA: the manifest is served as JSON with the installable icon set', async () => {
  const app = await boot();
  try {
    const res = await fetch(`${app.base}/manifest.webmanifest`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /manifest\+json/);
    const manifest = await res.json();
    assert.equal(manifest.name, 'Elaraby Healthcare');
    assert.equal(manifest.short_name, 'Elaraby Healthcare');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.lang, 'en');
    assert.equal(manifest.dir, 'ltr');
    const sizes = manifest.icons.map((i) => i.sizes);
    assert.ok(sizes.includes('192x192'), 'a 192 icon is declared');
    assert.ok(sizes.includes('512x512'), 'a 512 icon is declared');
    assert.ok(manifest.icons.some((i) => i.purpose === 'maskable'), 'a maskable icon is declared');

    for (const icon of manifest.icons) {
      const img = await fetch(app.base + icon.src);
      assert.equal(img.status, 200, `${icon.src} is reachable`);
      assert.match(img.headers.get('content-type') || '', /image\/png/);
    }
  } finally { await app.close(); }
});

test('PWA: the service worker is served from the root scope and never cached', async () => {
  const app = await boot();
  try {
    const res = await fetch(`${app.base}/sw.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /javascript/);
    assert.match(res.headers.get('cache-control') || '', /no-store/);
    assert.equal(res.headers.get('service-worker-allowed'), '/');
    const body = await res.text();
    assert.ok(body.includes("addEventListener('fetch'"), 'the worker handles fetches');
    assert.ok(body.includes('/offline'), 'the worker knows the offline page');
    assert.ok(body.includes("request.method !== 'GET'"), 'the worker leaves non-GET requests alone');
    assert.ok(body.includes("'/healthz'"), 'healthz is never cached');
  } finally { await app.close(); }
});

test('PWA: the offline page renders without signing in', async () => {
  const app = await boot();
  try {
    const res = await fetch(`${app.base}/offline`, { redirect: 'manual' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('You are offline'));
    assert.ok(html.includes('Try again'));
    assert.ok(!/[\u0600-\u06FF]/.test(html), 'the offline page is English only');
  } finally { await app.close(); }
});

test('PWA: every page carries the manifest, the theme colour and the install banner', async () => {
  const app = await boot();
  try {
    const login = await fetch(`${app.base}/login`);
    const loginHtml = await login.text();
    assert.ok(loginHtml.includes('rel="manifest" href="/manifest.webmanifest"'));
    assert.ok(loginHtml.includes('name="theme-color" content="#1A4FC4"'));
    assert.ok(loginHtml.includes('rel="apple-touch-icon"'));
    assert.ok(loginHtml.includes('name="apple-mobile-web-app-capable"'));

    const home = await fetch(`${app.base}/`);
    const homeHtml = await home.text();
    assert.ok(homeHtml.includes('id="pwa-install"'), 'the install banner is in the layout');
    assert.ok(homeHtml.includes('elaraby-logo'), 'the brand logo is on the page');
    assert.ok(homeHtml.includes('Pilot version'), 'the pilot disclaimer is on the page');
    assert.ok(homeHtml.includes("navigator.serviceWorker.register('/sw.js')"), 'the worker is registered');
  } finally { await app.close(); }
});

test('login: the Arabic pilot note sits under the logo, marked as Arabic, and the English disclaimer stays', async () => {
  const app = await boot();
  try {
    const res = await fetch(`${app.base}/login`);
    const html = await res.text();
    const note = html.match(/<p class="pilot-note-ar"[^>]*>([^<]+)<\/p>/);
    assert.ok(note, 'the Arabic note is on the login page');
    assert.match(html, /<p class="pilot-note-ar" dir="rtl" lang="ar">/, 'the note carries dir=rtl and lang=ar');
    assert.match(note[1], /[\u0600-\u06FF]/, 'the note is in Arabic');
    const logoAt = html.indexOf('login-logo');
    const noteAt = html.indexOf('pilot-note-ar');
    assert.ok(logoAt > 0 && noteAt > logoAt, 'the note comes after the logo');
    assert.ok(html.includes('Pilot version — for evaluation only. Not for commercial or promotional use.'),
      'the English disclaimer is still there');
  } finally { await app.close(); }
});

test('install banner: shows on every visit, hides for the visit only, and guides when the browser prompt is gone', async () => {
  const app = await boot();
  try {
    const res = await fetch(`${app.base}/login`);
    const html = await res.text();
    assert.ok(!html.includes('localStorage'), 'the dismissal is not stored forever');
    assert.ok(html.includes('sessionStorage'), 'the dismissal lasts for the visit only');
    assert.ok(html.includes("display-mode: standalone"), 'an installed app shows no banner');
    assert.ok(html.includes('open the browser menu'), 'Android users get the menu path');
    assert.ok(html.includes('Add to Home Screen'), 'iOS users get the Share path');
    assert.ok(html.includes('id="pwa-install-btn" hidden'), 'the button waits for a real install prompt');
  } finally { await app.close(); }
});

test('mobile: every page ships the table wrapper script and the hardening rules', async () => {
  const app = await boot();
  try {
    const js = await (await fetch(`${app.base}/static/app.js`)).text();
    assert.ok(js.includes('table-wrap'), 'tables are wrapped in a scroller');
    assert.ok(js.includes("closest('.table-wrap')"), 'already wrapped tables are left alone');
    const css = await (await fetch(`${app.base}/static/styles.css`)).text();
    assert.ok(css.includes('overflow-x: hidden'), 'the page cannot scroll sideways');
    assert.ok(css.includes('.table-wrap { overflow-x: auto'), 'the table scroller is styled');
    assert.ok(/@media \(max-width: 720px\)[\s\S]*font-size: 16px/.test(css), 'fields are 16px on a phone');
  } finally { await app.close(); }
});
