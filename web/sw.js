// Cache-first Service Worker strictly for immutable album art (/api/image/*).
// UI shell assets (HTML/JS/CSS) are never cached here so updates always load immediately.
const ART_CACHE = "roon-art-v1";
const MAX_ART_ENTRIES = 1500;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== ART_CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith("/api/image/")) return;

  event.respondWith(
    caches.open(ART_CACHE).then(async (cache) => {
      const cached = await cache.match(event.request);
      if (cached) return cached;

      const resp = await fetch(event.request);
      if (resp.ok) {
        cache.put(event.request, resp.clone()).then(() => trimCache(cache)).catch(() => {});
      }
      return resp;
    })
  );
});

async function trimCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_ART_ENTRIES) return;
  const excess = keys.length - Math.floor(MAX_ART_ENTRIES * 0.85);
  await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
}
