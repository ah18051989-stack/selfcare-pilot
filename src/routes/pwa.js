import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', '..', 'public');

// PWA plumbing: the manifest, the service worker and the offline page are public
// (they must load before sign-in, and the service worker has to control /login too).
export default function pwaRoutes() {
  const r = express.Router();

  r.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json');
    res.set('Cache-Control', 'public, max-age=3600');
    res.sendFile(path.join(publicDir, 'manifest.webmanifest'));
  });

  r.get('/sw.js', (req, res) => {
    res.type('application/javascript');
    // The worker itself must never be cached, so a new deploy is picked up on the next visit.
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Service-Worker-Allowed', '/');
    res.sendFile(path.join(publicDir, 'sw.js'));
  });

  r.get('/offline', (req, res) => {
    res.render('offline', { title: 'Offline' });
  });

  return r;
}
