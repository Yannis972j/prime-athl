import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'public', 'sw.js'), 'utf8');

// Exécute sw.js dans un faux contexte de service worker et renvoie le gestionnaire « fetch ».
function loadFetchHandler() {
  let handler = null;
  const ctx = {
    self: { location: { origin: 'https://prime-athl.onrender.com' }, addEventListener: (t, f) => { if (t === 'fetch') handler = f; }, skipWaiting() {}, clients: { claim() {} }, registration: {} },
    caches: { open: async () => ({ addAll: async () => {}, add: async () => {}, put: async () => {} }), keys: async () => [], match: async () => undefined, delete: async () => {} },
    fetch: async () => ({ ok: true, clone() { return this; } }), Request: class {}, Response: class {}, URL, setTimeout: () => 0, clearTimeout() {}, console,
  };
  ctx.self.self = ctx.self;
  vm.runInNewContext(src, { ...ctx, addEventListener: ctx.self.addEventListener }, { filename: 'sw.js' });
  return handler;
}
const call = (handler, method, url) => {
  let responded = false;
  handler({ request: { method, url }, respondWith: () => { responded = true; }, waitUntil() {} });
  return responded;
};

test('le service worker ne touche pas aux requêtes cross-origin ni aux non-GET (envoi de vidéo vers Cloudinary)', () => {
  const h = loadFetchHandler();
  assert.ok(h, 'gestionnaire fetch enregistré');
  assert.equal(call(h, 'POST', 'https://api.cloudinary.com/v1_1/x/video/upload'), false);
  assert.equal(call(h, 'GET', 'https://res.cloudinary.com/x/video/upload/a.mp4'), false);
  assert.equal(call(h, 'POST', 'https://prime-athl.onrender.com/icon-192.png'), false);
});

test('le service worker continue de gérer les ressources statiques de l\'appli (même origine, GET)', () => {
  const h = loadFetchHandler();
  assert.equal(call(h, 'GET', 'https://prime-athl.onrender.com/icon-192.png'), true);
});
