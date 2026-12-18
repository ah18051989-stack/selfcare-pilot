// اختبار الـ Worker اللي بيصحّي المنصة: بيفحص الردود كلها من غير أي نداء حقيقي لـ Render.
import test from 'node:test';
import assert from 'node:assert/strict';
let modCounter = 0;
// كل اختبار بياخد نسخة جديدة من الـ Worker عشان الحاجز الداخلي (20 ثانية) مايسرّبش بين الاختبارات
async function freshWorker() {
  modCounter += 1;
  const mod = await import(`../ops/cloudflare-wake/worker.js?case=${modCounter}`);
  return mod.default;
}

const ENV = {
  RENDER_API_KEY: 'test-key',
  SERVICE_ID: 'srv-test',
  ALLOWED_ORIGIN: 'https://ah18051989-stack.github.io',
  APP_URL: 'https://selfcare-pilot.onrender.com',
};

function stubFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body, headers: init.headers });
    return handler(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const response = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const call = async (path, method = 'POST', env = ENV) => {
  const worker = await freshWorker();
  return worker.fetch(new Request(`https://wake.example.workers.dev${path}`, { method }), env);
};

test('wake worker: preflight and unknown paths', async () => {
  const pre = await call('/wake', 'OPTIONS');
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), ENV.ALLOWED_ORIGIN);
  assert.equal(pre.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');

  const notFound = await call('/something', 'POST');
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error, 'not_found');
});

test('wake worker: a missing secret is refused, not silently accepted', async () => {
  const res = await call('/wake', 'POST', { ...ENV, RENDER_API_KEY: '' });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'worker_not_configured');
});

test('wake worker: triggers one deploy and returns its id', async () => {
  const { calls, restore } = stubFetch((url) => {
    if (url.includes('/deploys?limit=1')) return response(200, [{ deploy: { id: 'dep-old', status: 'live' } }]);
    return response(201, { id: 'dep-new', status: 'created' });
  });
  try {
    const res = await call('/wake', 'POST');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.deploy_id, 'dep-new');
    assert.equal(body.health, `${ENV.APP_URL}/healthz`);
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/deploys'));
    assert.ok(post, 'the worker calls the Render deploy endpoint');
    assert.match(String(post.headers.Authorization), /^Bearer test-key$/);
    assert.equal(JSON.parse(post.body).clearCache, 'do_not_clear');
  } finally { restore(); }
});

test('wake worker: a running deploy is not queued twice', async () => {
  const { calls, restore } = stubFetch((url) => {
    if (url.includes('/deploys?limit=1')) return response(200, [{ deploy: { id: 'dep-running', status: 'build_in_progress' } }]);
    return response(201, { id: 'dep-should-not-happen', status: 'created' });
  });
  try {
    const res = await call('/wake', 'POST');
    const body = await res.json();
    assert.equal(body.already, true);
    assert.equal(body.deploy_id, 'dep-running');
    assert.ok(!calls.some((c) => c.method === 'POST' && c.url.endsWith('/deploys')), 'no second deploy is created');
  } finally { restore(); }
});

test('wake worker: a Render rejection is reported, not hidden', async () => {
  const { restore } = stubFetch((url) => {
    if (url.includes('/deploys?limit=1')) return response(200, []);
    return response(401, { message: 'invalid api key' });
  });
  try {
    const res = await call('/wake', 'POST');
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'invalid api key');
  } finally { restore(); }
});
