const CACHE_NAME = "writing-notebook-v14";
const APP_SHELL = [
  "./",
  "./index.html",
  "./synthesis.html",
  "./shelf.html",
  "./notes.html",
  "./quotes.html",
  "./study.html",
  "./reader.html",
  "./styles.css",
  "./app.js",
  "./workspace.js",
  "./writing-store.js",
  "./pdf-view.js",
  "./lib/util.js",
  "./editor.html",
  "./assets/editor.bundle.js",
  "./assets/vendor/pdfjs/pdf.min.mjs",
  "./assets/vendor/pdfjs/pdf.worker.min.mjs",
  "./assets/vendor/jspdf/jspdf.umd.min.js",
  "./assets/vendor/fonts/fonts.css",
  "./assets/vendor/fonts/dm-sans-latin-400-normal.woff2",
  "./assets/vendor/fonts/dm-sans-latin-500-normal.woff2",
  "./assets/vendor/fonts/dm-sans-latin-600-normal.woff2",
  "./assets/vendor/fonts/dm-sans-latin-700-normal.woff2",
  "./assets/vendor/fonts/literata-latin-400-normal.woff2",
  "./assets/vendor/fonts/literata-latin-400-italic.woff2",
  "./assets/vendor/fonts/literata-latin-500-normal.woff2",
  "./assets/vendor/fonts/literata-latin-600-normal.woff2",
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
