const CACHE_NAME = "e-hatud-costumer-v3";
const CACHE_PREFIX = "e-hatud-costumer-";
const APP_ENTRY = new URL("./costumer.html", self.registration.scope);
const ASSETS_TO_CACHE = [
  "./",
  "./costumer.html",
  "./costumer-manifest.json",
  "./customer-icon-192.png",
  "./customer-icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(ASSETS_TO_CACHE.map((url) => cache.add(url)))
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req, { cache: "no-store" })
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          return (
            (await cache.match(APP_ENTRY)) ||
            (await cache.match("./costumer.html")) ||
            (await cache.match("./")) ||
            Response.error()
          );
        }
        return Response.error();
      })
  );
});
```[cite: 1, 9]

Kung gusto nimo nga i-fix pud nato ang isyu nga wala sa highway ang linya sa mapa ug `0.0 km` gihapon ang distance sa `costumer.html` / `rider.html`, pwede nato na usbon direkta—gusto ba nimo nga i-update na nato?[cite: 1, 2, 8]
