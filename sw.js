/* E-Hatud unified service worker: Rider + Customer + Admin (one scope). Bump VERSION each deploy. */
const VERSION = "v7";
const PREFIX = "e-hatud-";
const SHELL = `${PREFIX}shell-${VERSION}`;
const LIBS = `${PREFIX}lib-v1`;
const SHELL_ASSETS = [
  "./rider.html", "./customer.html", "./admin.html", "./ehatud-core.js",
  "./rider-manifest.json", "./customer-manifest.json", "./admin-manifest.json",
  "./rider-icon-192.png", "./rider-icon-512.png", "./rider-maskable-192.png", "./rider-maskable-512.png",
  "./customer-icon-192.png", "./customer-icon-512.png", "./customer-maskable-192.png", "./customer-maskable-512.png",
  "./admin-icon-192.png", "./admin-icon-512.png", "./admin-maskable-192.png", "./admin-maskable-512.png",
  "./admin-apple-180.png", "./customer-apple-180.png", "./rider-apple-180.png"
];
const LIB_HOSTS = ["cdn.tailwindcss.com", "unpkg.com", "www.gstatic.com", "cdnjs.cloudflare.com", "fonts.googleapis.com", "fonts.gstatic.com"];
const BYPASS = /firebaseio\.com|firebasedatabase\.app|identitytoolkit|securetoken|nominatim|router\.project-osrm|osrm/;

self.addEventListener("install", (event) => {
  // No skipWaiting here: the page triggers it only when the user taps Update.
  event.waitUntil(caches.open(SHELL).then((c) => Promise.allSettled(SHELL_ASSETS.map((u) => c.add(new Request(u, { cache: "reload" }))))));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL, LIBS]);
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && !keep.has(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("message", async (event) => {
  const t = event.data && event.data.type;
  if (t === "SKIP_WAITING") self.skipWaiting();
  if (t === "CLEAR_CACHES") {
    for (const k of await caches.keys()) if (k.startsWith(PREFIX)) await caches.delete(k);
    if (event.source) event.source.postMessage({ type: "CACHES_CLEARED" });
  }
});

// Stale-While-Revalidate: answer from cache instantly, refresh in background.
async function swr(event, cacheName, ignoreSearch) {
  const req = event.request;
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req, { ignoreSearch });
  const net = fetch(req).then((res) => {
    if (res && (res.ok || res.type === "opaque")) cache.put(req, res.clone()).catch(() => {});
    return res;
  }).catch(() => null);
  if (hit) { event.waitUntil(net); return hit; }
  const fresh = await net;
  if (fresh) return fresh;
  if (req.mode === "navigate") {
    const fb = await cache.match(new URL(req.url).pathname, { ignoreSearch: true });
    if (fb) return fb;
  }
  return Response.error();
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || BYPASS.test(req.url)) return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) return event.respondWith(swr(event, SHELL, true));
  if (LIB_HOSTS.includes(url.hostname)) return event.respondWith(swr(event, LIBS, false));
});
