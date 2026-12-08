const CACHE_NAME = 'xenmedia-shell-v18';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/web-offline.js',
  '/logo.svg?v=20261208',
  '/apple-touch-icon.png?v=20261208',
  '/icons/favicon-32.png?v=20261208',
  '/icons/icon-192.png?v=20261208',
  '/icons/icon-512.png?v=20261208',
  '/icons/icon-maskable-192.png?v=20261208',
  '/icons/icon-maskable-512.png?v=20261208',
  '/manifest.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/server-config.json') return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/')) return;

  // Network-first for shell assets, fallback to cache when offline
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
  );
});
