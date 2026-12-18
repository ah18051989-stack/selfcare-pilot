// /healthz بس هو اللي مفتوح لدومين تاني (صفحة "صحّي المنصة") — باقي المنصة مقفولة زي ما هي
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../src/db/index.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

async function boot() {
  const db = openDb(':memory:');
  migrate(db);
  await seed(db, { password: 'Pilot@12345' });
  const config = { ...loadConfig({}), sessionSecret: 'test-secret-0123456789abcdef' };
  const app = createApp({ db, config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('/healthz answers a cross-origin page with CORS, and nothing else does', async () => {
  const { base, close } = await boot();
  try {
    const health = await fetch(`${base}/healthz`, { headers: { origin: 'https://example.github.io' } });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), '*');
    assert.equal(health.headers.get('cache-control'), 'no-store');
    const body = await health.json();
    assert.equal(body.ok, true);

    const preflight = await fetch(`${base}/healthz`, { method: 'OPTIONS', headers: { origin: 'https://example.github.io' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

    const login = await fetch(`${base}/login`, { headers: { origin: 'https://example.github.io' } });
    assert.equal(login.headers.get('access-control-allow-origin'), null, 'other pages stay closed');
  } finally { await close(); }
});
