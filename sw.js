const VERSION = 'v1.0.17';
const SCOPE_PREFIX = '/E-Hatud/';

const CACHES = {
  customer: `ehatud-customer-${VERSION}`,
  rider: `ehatud-rider-${VERSION}`,
  admin: `ehatud-admin-${VERSION}`,
  shared: `ehatud-shared-${VERSION}`
};

const ASSETS = {
  customer: [
    '/E-Hatud/customer.html',
    '/E-Hatud/customer-manifest.json',
    '/E-Hatud/customer-icon-192.png',
    '/E-Hatud/customer-icon-512.png',
    '/E-Hatud/customer-maskable-192.png',
    '/E-Hatud/customer-maskable-512.png'
  ],
  rider: [
    '/E-Hatud/rider.html',
    '/E-Hatud/rider-manifest.json',
    '/E-Hatud/rider-icon-192.png',
    '/E-Hatud/rider-icon-512.png',
    '/E-Hatud/rider-maskable-192.png',
    '/E-Hatud/rider-maskable-512.png'
  ],
  admin: [
    '/E-Hatud/admin.html',
    '/E-Hatud/admin-manifest.json',
    '/E-Hatud/admin-icon-192.png',
    '/E-Hatud/admin-icon-512.png',
    '/E-Hatud/admin-maskable-192.png',
    '/E-Hatud/admin-maskable-512.png'
  ],
  shared: [
    '/E-Hatud/ehatud-core.js'
  ]
};

function getRoleFromPath(pathname) {
  if (pathname.includes('rider')) return 'rider';
  if (pathname.includes('admin')) return 'admin';
  if (pathname.includes('customer')) return 'customer';
  return 'shared';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all(
      Object.keys(ASSETS).map((role) =>
        caches.open(CACHES[role]).then((cache) =>
          Promise.all(
            ASSETS[role].map((url) =>
              cache.add(url).catch(() => null)
            )
          )
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  const validCaches = new Set(Object.values(CACHES));
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith('ehatud-') && !validCaches.has(key))
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(SCOPE_PREFIX)) return;

  const role = getRoleFromPath(url.pathname);
  const cacheName = CACHES[role];

  // HTML navigation: Network-first para dili ma-stuck sa daan nga page
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(cacheName).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((r) => r || caches.match(`/E-Hatud/${role}.html`))
        )
    );
    return;
  }

  // Assets (JS, manifest, icons): Cache-first + background refresh
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(cacheName).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});
