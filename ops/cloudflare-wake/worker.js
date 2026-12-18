// Cloudflare Worker: يفتح باب واحد بس — "صحّي المنصة".
// بيستقبل POST /wake ويشغّل ديبلوي على Render بمفتاح متخزن كـ secret جوه الـ Worker.
// المفتاح عمره ما بيطلع للمتصفح ولا للصفحة العامة.

const RENDER_API = 'https://api.render.com/v1';

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors },
  });
}

// حاجز بسيط للطلبات المتكررة في نفس الـ isolate (حماية إضافية فوق فحص حالة الديبلوي)
let lastTriggerAt = 0;

export default {
  async fetch(request, env) {
    const allowed = env.ALLOWED_ORIGIN || 'https://ah18051989-stack.github.io';
    const cors = {
      'Access-Control-Allow-Origin': allowed,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true }, 200, cors);
    if (request.method !== 'POST' || url.pathname !== '/wake') {
      return json({ ok: false, error: 'not_found' }, 404, cors);
    }

    if (!env.RENDER_API_KEY || !env.SERVICE_ID) {
      return json({ ok: false, error: 'worker_not_configured' }, 500, cors);
    }

    const auth = { Authorization: `Bearer ${env.RENDER_API_KEY}`, Accept: 'application/json' };

    // لو فيه ديبلوي شغال بالفعل، مانعملش واحد تاني
    if (Date.now() - lastTriggerAt < 20000) {
      return json({ ok: true, already: true, reason: 'recent_trigger' }, 200, cors);
    }
    try {
      const latest = await fetch(`${RENDER_API}/services/${env.SERVICE_ID}/deploys?limit=1`, { headers: auth });
      if (latest.ok) {
        const rows = await latest.json();
        const dep = (Array.isArray(rows) && rows[0] && (rows[0].deploy || rows[0])) || {};
        if (['created', 'build_in_progress', 'update_in_progress'].includes(dep.status)) {
          lastTriggerAt = Date.now();
          return json({ ok: true, already: true, deploy_id: dep.id, status: dep.status }, 200, cors);
        }
      }
    } catch (err) {
      // لو فحص الحالة فشل، بنكمل ونحاول نشغّل — الفشل الحقيقي هيظهر في نداء الديبلوي
    }

    let res;
    let body = {};
    try {
      res = await fetch(`${RENDER_API}/services/${env.SERVICE_ID}/deploys`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ clearCache: 'do_not_clear' }),
      });
      body = await res.json().catch(() => ({}));
    } catch (err) {
      return json({ ok: false, error: 'render_unreachable' }, 502, cors);
    }

    if (!res.ok) {
      return json({ ok: false, error: body.message || `render_${res.status}` }, 502, cors);
    }

    lastTriggerAt = Date.now();
    return json({
      ok: true,
      deploy_id: body.id || null,
      status: body.status || null,
      health: `${env.APP_URL || 'https://selfcare-pilot.onrender.com'}/healthz`,
    }, 200, cors);
  },
};
