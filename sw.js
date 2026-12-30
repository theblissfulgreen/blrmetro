/* BLR Metro service worker: opens fast from the phone's saved copy, refreshes in the background. */
const V = 'blr-v8';
const CORE = ['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];
// Big data files that rarely change: show the saved copy instantly, update it quietly.
const DATA = ['/metro.json', '/places.json', '/bus.json', '/news.json'];
// The app itself: open instantly from the saved copy; the newest version is saved for the next open.
const APP = ['/', '/index.html', '/js/fb.js', '/js/fb-rt.js', '/privacy.html', '/manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const keyOf = req => {
  const p = new URL(req.url).pathname;
  return p.endsWith('/') ? p + 'index.html' : p;
};

async function refresh(req, key) {
  // page loads (navigations) can't be re-fetched with extra options, so fetch them by address
  const res = await fetch(req.mode === 'navigate' ? req.url : req, { cache: 'no-cache' });
  if (res && res.ok) (await caches.open(V)).put(key, res.clone());
  return res;
}

// Saved copy first; fetch a fresh one in the background for next time.
async function staleWhileRevalidate(e, req, key) {
  const hit = await caches.match(key);
  const fresh = refresh(req, key).catch(() => null);
  if (hit) { e.waitUntil(fresh); return hit; }
  return (await fresh) || Response.error();
}

// Try the network for a few seconds (latest app and news), else use the saved copy.
async function networkWithTimeout(e, req, key, ms) {
  const net = refresh(req, key);
  e.waitUntil(net.catch(() => null));
  const hit = await caches.match(key);
  if (!hit) return net;
  const timer = new Promise(r => setTimeout(() => r(null), ms));
  try {
    const res = await Promise.race([net, timer]);
    return res || hit;
  } catch (err) {
    return hit;
  }
}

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
  if (u.origin === location.origin) {
    // a page address without a final slash (like /preview) is redirected by the website: leave it to the browser
    if (req.mode === 'navigate' && u.pathname !== '/' && !u.pathname.endsWith('/') && !/\.[a-z0-9]+$/i.test(u.pathname)) return;
    const key = keyOf(req);
    // ?live=1: the app asking for today's news in the background — always from the network, saved for next time.
    if (u.pathname === '/news.json' && u.searchParams.has('live')) {
      e.respondWith(refresh(new Request('/news.json'), key).catch(async () => (await caches.match(key)) || Response.error()));
      return;
    }
    if (DATA.includes(u.pathname) || APP.includes(u.pathname)) { e.respondWith(staleWhileRevalidate(e, req, key)); return; }
    e.respondWith(networkWithTimeout(e, req, key, 2500));
    return;
  }
  if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') { e.respondWith(cacheFirst(req)); return; }
});
