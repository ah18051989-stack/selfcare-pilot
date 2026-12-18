/* Elaraby Healthcare service worker.
   Static assets: cache-first. Pages: network-first with an offline fallback.
   Never caches POST requests, /healthz, or anything outside GET. */
const VERSION = 'selfcare-__BUILD__';
const STATIC_CACHE = `${VERSION}-static`;
const PAGE_CACHE = `${VERSION}-pages`;
const OFFLINE_URL = '/offline';

const PRECACHE = [
  OFFLINE_URL,
  '/static/styles.css',
  '/static/app.js',
  '/static/icons/icon-192-v2.png',
  '/static/icons/icon-512-v2.png',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(STATIC_CACHE);
    await cache.addAll(PRECACHE).catch(() => {});
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

const isStatic = (url) => url.pathname.startsWith('/static/') || url.pathname.startsWith('/icons/');
const neverCache = (url, request) => (
  request.method !== 'GET'
  || url.pathname === '/healthz'
  || url.pathname === '/sw.js'
  || url.pathname.startsWith('/icd10/')
  || url.pathname === '/login'
  || url.pathname === '/logout'
);

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (neverCache(url, request)) return;

  if (isStatic(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      const res = await fetch(request);
      if (res.ok) cache.put(request, res.clone());
      return res;
    })());
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(request);
        if (res.ok) {
          const cache = await caches.open(PAGE_CACHE);
          cache.put(request, res.clone());
        }
        return res;
      } catch {
        const cache = await caches.open(PAGE_CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        const offline = await caches.open(STATIC_CACHE);
        return (await offline.match(OFFLINE_URL)) || new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain' } });
      }
    })());
  }
});
