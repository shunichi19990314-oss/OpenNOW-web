/**
 * OpenNOW Web service worker.
 *
 * Deliberately narrow scope: cache the app shell and static assets so the UI
 * loads instantly and survives flaky networks. Never touches /api/ (session
 * cookies, catalog, CloudMatch relay) or the /api/signaling WebSocket, because
 * stale cached responses there would break authentication and streaming.
 *
 * Vite emits content-hashed asset filenames, so hashed bundles are cached
 * permanently and a version bump naturally leaves old entries unreferenced.
 */
const CACHE_VERSION = "opennow-v3-ja";
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const ASSET_CACHE = `${CACHE_VERSION}-assets`;
const APP_SHELL = ["/", "/index.html", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !key.startsWith(CACHE_VERSION))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isNeverCached(url) {
  return url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/src/") ||
    // The password gate answers 402 with its own HTML form. Caching it would
    // (a) wedge a visitor on the unlock screen after the shell has been
    // fetched once offline, and (b) leave the gate page in the profile after
    // the password is lifted.
    url.pathname.startsWith("/access") ||
    url.origin !== self.location.origin;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (isNeverCached(url)) return;

  const isNavigation = request.mode === "navigate";
  const isHashedAsset = url.pathname.startsWith("/assets/");

  // Hashed assets are immutable: serve from cache, fall back to network once.
  if (isHashedAsset) {
    event.respondWith(
      caches.match(request).then((cached) => cached ?? fetchAndCache(request, ASSET_CACHE)),
    );
    return;
  }

  // Navigations and the shell use network-first so deploys show up immediately,
  // falling back to the cached shell when offline OR when the edge returns an
  // error page (5xx HTML is common during Railway redeploy windows).
  if (isNavigation || APP_SHELL.includes(url.pathname)) {
    event.respondWith(
      fetchAndCache(request, SHELL_CACHE)
        .then((response) => {
          // 402 = the site password gate. It is a *page*, not a failure, so it
          // must reach the visitor as-is — never be replaced by the cached app
          // shell (which would look like an unlocked site) and never be cached.
          if (response.status === 402) return response;
          return response.ok
            ? response
            : cachedShell(request).then((cached) => cached ?? response);
        })
        .catch(() => cachedShell(request)),
    );
    return;
  }

  // Everything else static (icons, logos): stale-while-revalidate.
  event.respondWith(
    caches.match(request).then((cached) => {
      const revalidate = fetchAndCache(request, ASSET_CACHE).catch(() => cached);
      return cached ?? revalidate;
    }),
  );
});

function cachedShell(request) {
  return caches
    .match(request)
    .then((cached) => cached ?? caches.match("/index.html"))
    .then((cached) =>
      cached ??
      new Response("OpenNOW Web is unavailable offline.", {
        status: 503,
        statusText: "Service Unavailable",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      }),
    );
}

async function fetchAndCache(request, cacheName) {
  const response = await fetch(request);
  if (response.ok && response.status !== 402 && response.type === "basic") {
    const cache = await caches.open(cacheName);
    cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}
