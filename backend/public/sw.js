// Prime Athl — Service Worker
const CACHE = 'prime-athl-v16'; // v16 : le SW ne touche plus aux requêtes cross-origin / non-GET (envoi direct des vidéos vers Cloudinary). v15 : /pdf-brand.js en réseau d'abord

// ── Keep-alive : ping le serveur toutes les 10min pour éviter le cold start Render ──
const PING_INTERVAL = 10 * 60 * 1000;
let pingTimer = null;
function schedulePing() {
  if (pingTimer) clearTimeout(pingTimer);
  pingTimer = setTimeout(async () => {
    try { await fetch('/api/health'); } catch {}
    schedulePing();
  }, PING_INTERVAL);
}
// Ne jamais mettre Muscu.html/share.html en cache : ils changent à chaque deploy — sans ça,
// un utilisateur qui a l'app installée (PWA) et rouvre un ancien lien de partage reste bloqué
// sur la version de share.html mise en cache à sa première visite, indéfiniment (le cache-first
// ci-dessous ne revalide jamais, et la clé de cache inclut même le ?t=token donc chaque lien
// distinct se met en cache séparément).
const STATIC = ['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/notif-badge.png'];
// share.html : jamais en cache (une page par lien partagé, jeton dans l'URL).
// Muscu.html : réseau d'abord (toujours la dernière version quand on est en ligne), mais la dernière version
// reçue est gardée pour pouvoir OUVRIR l'appli sans réseau (salle de sport en sous-sol, métro…).
const NEVER_CACHE_SUFFIXES = ['/Muscu.html', '/share.html'];
const OFFLINE_APP = '/Muscu.html';
// Modules de l'appli qui changent avec elle : réseau d'abord, copie en cache seulement pour le hors-ligne.
// /pdf-brand.js en « cache d'abord » restait figé à la 1re version téléchargée : le bouton PDF (dans Muscu.html,
// toujours à jour) appelait alors l'ancien module, sans nom d'élève ni fourchettes de reps.
const NETWORK_FIRST = ['/pdf-brand.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(async c => {
    await c.addAll(STATIC);
    // L'appli elle-même : mise de côté dès l'installation (échec toléré : elle sera mise en cache à la prochaine visite).
    try { await c.add(new Request(OFFLINE_APP, { cache: 'reload' })); } catch (e) { /* hors ligne à l'installation */ }
  }).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  schedulePing();
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  // Requêtes vers un AUTRE domaine (ex. envoi de vidéo vers api.cloudinary.com) ou autres que GET : on ne s'en mêle pas.
  // Avant, le « cache d'abord » ci-dessous les interceptait et les refaisait depuis le SW, soumis à SA politique de
  // sécurité (celle de l'époque de son installation) → « Réseau coupé » alors que le réseau allait très bien.
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== self.location.origin) return;
  // API calls : réseau d'abord, pas de cache
  if (e.request.url.includes('/api/')) return;
  // Muscu.html / share.html : toujours réseau (jamais cache) pour avoir la dernière version.
  // On compare le pathname seul (pas l'URL complète) pour ignorer le ?t=token de share.html.
  const path = new URL(e.request.url).pathname;
  if (path === OFFLINE_APP && e.request.method === 'GET') {
    e.respondWith(fetch(e.request).then(res => {
      if (res.ok) { const clone = res.clone(); caches.open(CACHE).then(c => c.put(OFFLINE_APP, clone)); }
      return res;
    }).catch(() => caches.match(OFFLINE_APP).then(c => c || new Response('Hors ligne — reconnecte-toi pour accéder à Prime Athl.', { status: 503, headers: { 'Content-Type': 'text/plain;charset=utf-8' } }))));
    return;
  }
  if (NETWORK_FIRST.includes(path) && e.request.method === 'GET') {
    e.respondWith(fetch(e.request).then(res => {
      if (res.ok) { const clone = res.clone(); caches.open(CACHE).then(c => c.put(e.request, clone)); }
      return res;
    }).catch(() => caches.match(e.request).then(c => c || Response.error())));
    return;
  }
  if (NEVER_CACHE_SUFFIXES.some(s => path === s)) {
    e.respondWith(fetch(e.request).catch(() => caches.match(e.request).then(c => c || new Response('Hors ligne — reconnecte-toi pour accéder à Prime Athl.', { status: 503, headers: { 'Content-Type': 'text/plain;charset=utf-8' } }))));
    return;
  }
  // Autres assets statiques : cache d'abord, réseau en fallback
  e.respondWith(
    caches.match(e.request).then(cached => cached || fetch(e.request).then(res => {
      if (res.ok && e.request.method === 'GET') {
        const clone = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, clone));
      }
      return res;
    }))
  );
});

// ── Push Notifications ───────────────────────────────
self.addEventListener('push', e => {
  let data = {};
  try { data = JSON.parse(e.data.text()); } catch {}
  e.waitUntil(
    self.registration.showNotification(data.title || 'Prime Athl', {
      body: data.body || '',
      icon: data.icon || '/push-icon.webp',
      // Badge barre d'état Android : logo monochrome à fond transparent (silhouette).
      badge: data.badge || '/notif-badge.png',
      image: data.image || undefined,
      // Tag UNIQUE par notification (sauf si le serveur en impose un, ex: messages d'une conversation).
      // Avant, toutes partageaient le tag 'prime-athl' : chaque nouvelle notification REMPLAÇAIT la
      // précédente → un athlète qui recevait « Nouveau programme » puis « Feedback » ne voyait que la
      // dernière, l'autre disparaissait avant d'être lue.
      tag: data.tag || ('prime-athl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)),
      renotify: true,
      data: { url: data.url || '/Muscu.html' },
    })
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = e.notification.data?.url || '/Muscu.html';
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) {
        if (c.url.includes('/Muscu.html') && 'focus' in c) return c.focus();
      }
      return clients.openWindow(target);
    })
  );
});
