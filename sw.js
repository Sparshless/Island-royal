// after one online visit the game opens without internet
const NAME = 'royale-v1';
const LIB = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
self.addEventListener('install', e => e.waitUntil(caches.open(NAME).then(c => c.addAll(['./', LIB])).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const url = e.request.url;
  if (e.request.method !== 'GET') return;
  if (url === LIB) return e.respondWith(caches.match(LIB).then(hit => hit || fetch(e.request)));
  if (e.request.mode === 'navigate') e.respondWith(
    fetch(e.request).then(res => { const copy = res.clone(); caches.open(NAME).then(c => c.put('./', copy)); return res; })
      .catch(() => caches.match('./')));
});
