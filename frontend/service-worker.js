const CACHE_NAME = "writing-notebook-v8";
const APP_SHELL = [
  "./",
  "./index.html",
  "./shelf.html",
  "./notes.html",
  "./quotes.html",
  "./study.html",
  "./reader.html",
  "./styles.css",
  "./app.js",
  "./workspace.js",
  "./writing-store.js",
  "./lib/util.js",
  "./editor.html",
  "./assets/editor.bundle.js",
  "./manifest.webmanifest",
  "./assets/app-icon-192.png",
  "./assets/app-icon-512.png",
  "./assets/app-icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
    })
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== "GET" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/")) {
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        // IDs and page positions live in the URL; the cached page is shared.
        if (url.origin === self.location.origin) {
          const page = await caches.match(url.origin + url.pathname);
          if (page) return page;
        }
        return Response.error();
      })
  );
});
