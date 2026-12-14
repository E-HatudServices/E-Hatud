/* E-Hatud unified service worker: Rider + Customer + Admin (one scope). Bump VERSION each deploy. */
const VERSION = "v14";
const PREFIX = "e-hatud-";
const SHELL = `${PREFIX}shell-${VERSION}`;
const LIBS = `${PREFIX}lib-v1`;
const SHELL_ASSETS = [
  "./index.html", "./rider.html", "./customer.html", "./admin.html", "./ehatud-core.js", "./ehatud-ui.css",
  "./rider-manifest.json", "./customer-manifest.json", "./admin-manifest.json",
  "./rider-icon-192.png", "./rider-icon-512.png", "./rider-maskable-192.png", "./rider-maskable-512.png",
  "./customer-icon-192.png", "./customer-icon-512.png", "./customer-maskable-192.png", "./customer-maskable-512.png",
  "./admin-icon-192.png", "./admin-icon-512.png", "./admin-maskable-192.png", "./admin-maskable-512.png",
  "./rider-apple-180.png", "./customer-apple-180.png", "./admin-apple-180.png"
];
const LIB_HOSTS = ["cdn.tailwindcss.com", "unpkg.com", "www.gstatic.com", "cdnjs.cloudflare.com", "fonts.googleapis.com", "fonts.gstatic.com"];
const BYPASS = /firebaseio\.com|firebasedatabase\.app|identitytoolkit|securetoken|firebaseinstallations|google-analytics|googletagmanager|nominatim|router\.project-osrm|osrm|overpass|arcgisonline|tile\.openstreetmap|basemaps\.cartocdn|tile\.opentopomap/;
// Map tiles are never cached by the worker (the browser HTTP cache handles them), so a stale or broken
// tile can never be replayed; tile and API hosts above always go straight to the network.
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener("install", (event) => {
  // Activate immediately: pages never reload on controllerchange, and app code is fetched
  // network-first, so a new worker can take over safely without interrupting an active trip.
  self.skipWaiting();
  event.waitUntil(caches.open(SHELL).then((c) => Promise.allSettled(SHELL_ASSETS.map((u) => c.add(new Request(u, { cache: "reload" }))))));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL, LIBS]);
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && !keep.has(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  const t = event.data && event.data.type;
  if (t === "SKIP_WAITING") self.skipWaiting();
  if (t === "CLEAR_CACHES") {
    event.waitUntil((async () => {
      for (const k of await caches.keys()) if (k.startsWith(PREFIX)) await caches.delete(k);
      if (event.source) event.source.postMessage({ type: "CACHES_CLEARED" });
    })());
  }
});

function isAppCode(req, url) {
  if (req.mode === "navigate" || req.destination === "document") return true;
  return /\.(html|js|mjs|css|json|webmanifest)$/i.test(url.pathname) || url.pathname.endsWith("/");
}

// Network-first for app code (HTML/JS/CSS/manifests): online users always get the latest deploy,
// offline users fall back to the last cached copy.
async function networkFirst(event, cacheName) {
  const req = event.request;
  const cache = await caches.open(cacheName);
  // Re-request by URL: a navigate-mode Request cannot be cloned with new init options.
  const net = fetch(req.url, { cache: "no-cache", credentials: "same-origin" }).then((res) => {
    if (res && res.ok) {
      const copy = res.clone();
      event.waitUntil(cache.put(req, copy).catch(() => {}));
    }
    return res;
  });
  try {
    const res = await Promise.race([
      net,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), NETWORK_TIMEOUT_MS))
    ]);
    if (res && (res.ok || res.status < 500)) return res;
  } catch (e) {}
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) {
    event.waitUntil(net.catch(() => {})); // keep refreshing the cache in the background
    return hit;
  }
  if (req.mode === "navigate") {
    const fb = (await cache.match(new URL(req.url).pathname, { ignoreSearch: true })) || (await cache.match("./index.html"));
    if (fb) return fb;
  }
  try { return await net; } catch (e) { return Response.error(); }
}

// Stale-While-Revalidate: answer from cache instantly, refresh in background (icons, CDN libraries).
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
  return fresh || Response.error();
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || BYPASS.test(req.url)) return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.endsWith("/sw.js")) return;
    return event.respondWith(isAppCode(req, url) ? networkFirst(event, SHELL) : swr(event, SHELL, true));
  }
  if (LIB_HOSTS.includes(url.hostname)) return event.respondWith(swr(event, LIBS, false));
});
