const CACHE_NAME = "modulum-v7-23-cache-1";
const STATIC_ASSETS = [
  "./MODULUM_v7.23.html",
  "./manifest.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Dejar pasar intactas las peticiones que no sean GET o que apunten a APIs / Supabase
  if (
    request.method !== "GET" ||
    url.hostname.includes("supabase.co") ||
    url.pathname.includes("make-server-e26c21fb") ||
    url.pathname.includes("/functions/v1/")
  ) {
    return;
  }

  // Navegación / HTML: red primero y respaldo en caché
  if (request.mode === "navigate" || request.destination === "document") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          return response;
        })
        .catch(() =>
          caches.match(request).then((cached) => cached || caches.match("./MODULUM_v7.23.html"))
        )
    );
    return;
  }

  // Recursos estáticos del mismo origen: caché con actualización en segundo plano
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request)
          .then((response) => {
            if (response && response.status === 200) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
  }
});