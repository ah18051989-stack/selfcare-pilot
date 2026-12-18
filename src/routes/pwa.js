import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeT } from '../i18n/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', '..', 'public');

// The cache name carries the deploy identity, so a new deploy replaces the cached assets
// instead of serving last week's CSS from the service worker.
function buildId() {
  const fromEnv = process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '';
  if (fromEnv) return String(fromEnv).slice(0, 12);
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(publicDir, '..', 'package.json'), 'utf8'));
    return `v${pkg.version || '0'}`;
  } catch {
    return 'dev';
  }
}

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
    const source = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8')
      .replace(/__BUILD__/g, buildId());
    res.send(source);
  });

  r.get('/offline', (req, res) => {
    res.render('offline', { title: 'Offline', t: makeT('en') });
  });

  return r;
}
