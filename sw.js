/* BLR Metro service worker: works offline, always prefers fresh content when online. */
const V = 'blr-v2';
// Only the small app shell is cached at install. The big data files are cached
// the first time the app loads them, so a first visit downloads them only once.
const CORE = ['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Network first (fresh news, new app versions), cache as offline fallback.
async function networkFirst(req) {
  const c = await caches.open(V);
  try {
    const res = await fetch(req, { cache: 'no-store' });
    if (res && res.ok) c.put(req.url.split('?')[0], res.clone());
    return res;
  } catch (err) {
    const hit = await c.match(req.url.split('?')[0]) || (req.mode === 'navigate' && await c.match('/index.html'));
    if (hit) return hit;
    throw err;
  }
}
// Fonts: cache first.
async function cacheFirst(req) {
  const c = await caches.open(V);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === location.origin) { e.respondWith(networkFirst(req)); return; }
  if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') { e.respondWith(cacheFirst(req)); return; }
});
