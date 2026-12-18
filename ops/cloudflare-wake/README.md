# صحّي المنصة — Cloudflare Worker

الـ Worker ده بيفتح باب واحد بس: `POST /wake` بيشغّل ديبلوي على Render.
مفتاح Render متخزن كـ **secret** جوه الـ Worker، وعمره ما بيوصل للمتصفح ولا لصفحة GitHub Pages.

## الإعداد (مرة واحدة، ~10 دقايق، مجاني)

1. حساب Cloudflare مجاني → **Workers & Pages** → **Create** → **Worker**.
2. الصق محتوى `worker.js` مكان الكود الافتراضي → **Deploy**.
3. **Settings → Variables and Secrets** وضيف:
   - `RENDER_API_KEY` — **Secret** (مفتاح Render API).
   - `SERVICE_ID` — نص عادي: `srv-dch7fvuc6qcc73bq7ah0`.
   - `ALLOWED_ORIGIN` — نص عادي: `https://ah18051989-stack.github.io`.
   - `APP_URL` — نص عادي: `https://selfcare-pilot.onrender.com`.
4. انسخ رابط الـ Worker (شكله `https://<name>.<account>.workers.dev`) وحطه في `WAKE_ENDPOINT` جوه `docs/wake/index.html`.

بديل عبر CLI: `npx wrangler deploy` من الفولدر ده، وبعدها `npx wrangler secret put RENDER_API_KEY`.

## اللي بيرجعه

| الحالة | الرد |
| --- | --- |
| اشتغل ديبلوي جديد | `{ok:true, deploy_id, status, health}` |
| فيه ديبلوي شغال بالفعل | `{ok:true, already:true, deploy_id, status}` |
| مفتاح غلط أو Render رافض | `{ok:false, error}` بـ 502 |
| مسار أو ميثود غلط | 404 |

الصفحة بعد الرد بتفضل تسأل `/healthz` كل 3 ثواني لحد ما المنصة ترد.

## التكلفة

الخطة المجانية: 100,000 طلب في اليوم، و10 مللي ثانية CPU للطلب. الاستخدام هنا طلب واحد كل مرة صحو، فالتكلفة صفر.
