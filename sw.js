// Keeps the app working offline. Bump VERSION after each update.
const VERSION = 'v22';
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
async function download() {
  const cache = await caches.open(CACHE);
  await Promise.all(FILES.map(async (f) => {
    const res = await fetch(`${f}?v=${VERSION}`, { cache: 'reload' });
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
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// App files: from this device at once, so a bad connection never delays the start.
// Updates arrive through a new VERSION, downloaded in the background.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    caches.open(CACHE)
      .then((c) => c.match(e.request, { ignoreSearch: true }))
      .then((hit) => hit || fetch(e.request)),
  );
});
