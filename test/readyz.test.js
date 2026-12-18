// /readyz: جهوزية حقيقية (العملية + الداتابيز) عشان صفحة "صحّي المنصة" ماتحوّلش
// المستخدم على صفحة الدخول قبل ما التطبيق يقدر يخدم فعلاً.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: 'Pilot@12345', providerPassword: 'Provider@2026' });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

test('readyz: reports ready when the database answers, and 503 when it does not', async () => {
  const app = await boot();
  try {
    const ok = await fetch(`${app.base}/readyz`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), '*');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.db, 'ready');

    const pre = await fetch(`${app.base}/readyz`, { method: 'OPTIONS' });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');

    // نفس الحاجة اللي بتحصل لما الداتابيز تكون نايمة
    app.db.close();
    const bad = await fetch(`${app.base}/readyz`);
    assert.equal(bad.status, 503);
    const badBody = await bad.json();
    assert.equal(badBody.ok, false);
    assert.equal(badBody.db, 'waking');
  } finally {
    await app.close();
  }
});

test('healthz stays a plain liveness check with CORS', async () => {
  const app = await boot();
  try {
    const res = await fetch(`${app.base}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.app, 'selfcare-pilot');
  } finally {
    await app.close();
  }
});
