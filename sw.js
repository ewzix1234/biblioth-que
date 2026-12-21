// Keeps the app working offline. Bump VERSION after each update.
const VERSION = 'v24';
const CACHE = `bibliotheque-${VERSION}`;
const FILES = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'db.js',
  'spreads.js',
  'sync.js',
  'manifest.webmanifest',
  'vendor/fflate.mjs', 'vendor/pdf.min.mjs',
  'vendor/pdf.worker.min.mjs',
  'icons/favicon.png',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

// The ?v= makes sure that all files come from this version, not from a server cache.
const fetchFresh = (f) => fetch(`${f}?v=${VERSION}`, { cache: 'reload' });

async function download() {
  const cache = await caches.open(CACHE);
  await Promise.all(FILES.map(async (f) => {
    const res = await fetchFresh(f);
    if (!res.ok) throw new Error(`${f}: ${res.status}`);
    await cache.put(f, res);
  }));
}

self.addEventListener('install', (e) => {
  e.waitUntil(download().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      // Only ours: the owner's other apps live at the same address.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('bibliotheque-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// App files: from this device at once, so a bad connection never delays the start.
// Updates arrive through a new VERSION, downloaded in the background.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    const name = (url.origin + url.pathname).slice(self.registration.scope.length) || './';
    if (!FILES.includes(name)) return fetch(e.request);
    // Offline copy erased (by another app at this address): build it all again.
    const res = await fetchFresh(name);
    if (name === './' && res.ok) e.waitUntil(download().catch(() => {}));
    return res;
  })());
});
