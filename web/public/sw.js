/*
 * Brief portal service worker.
 *
 * Cache boundaries — keep these narrow:
 *
 *   stored:   hashed build assets under `/_next/static/*` (production only),
 *             static public files (favicon, robots), and one synthetic
 *             offline notice.
 *   never:    document/HTML navigations, RSC payloads, `/api/*`, `/b/*`
 *             library pages, `/a/*` share pages, `/c/*` content-origin
 *             capability URLs, anything with `Set-Cookie`, `Cache-Control:
 *             private|no-store`, `Vary: Cookie`, a non-basic response, or a
 *             non-200 status.
 *
 * The optional recent-reader cache is not this service worker: it is an
 * explicit device-local snapshot written by `components/offline-cache.tsx`
 * after the user opts in. It never broadens network caching here.
 *
 * The shell cache is bounded to `MAX_ENTRIES` entries and `MAX_ASSET_BYTES`
 * per response. It is an app-shell cache, not a page cache: authenticated
 * database responses are never stored, so an offline reload shows only the
 * notice below.
 *
 * In development the component registers `/sw.js?dev=1`; `DEV` then disables
 * all static caching (HMR must never serve a stale chunk) while keeping the
 * navigation fallback for offline tests.
 */
const CACHE_PREFIX = "brief-";
const SHELL_CACHE = "brief-shell-v1";
const OFFLINE_CACHE = "brief-offline-v1";
const RECENT_CACHE = "brief-recent-v1";
const RECENT_PREFIX = "/b/";
const OFFLINE_KEY = "/__brief_offline__";
const MAX_ENTRIES = 64;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;

const DEV = new URL(self.location.href).searchParams.get("dev") === "1";
const IMMUTABLE_PREFIX = "/_next/static/";
const CACHEABLE_PATHS = new Set(["/favicon.ico", "/robots.txt"]);

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0a0f1a" media="(prefers-color-scheme: dark)">
<title>Offline — Brief</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f4f4f2;
  --fg: #101010;
  --muted: #5f5f5c;
  --border: #dcdcd8;
  --accent: #0f635e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0a0f1a;
    --surface: #101827;
    --fg: #edf2fb;
    --muted: #9aa8bf;
    --border: #253249;
    --accent: #8db6ff;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; }
body {
  display: grid;
  place-items: center;
  padding: 24px;
  background: var(--bg);
  color: var(--fg);
  font: 1rem/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
}
main {
  width: 100%;
  max-width: 36rem;
  padding: 24px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
}
h1 {
  margin: 0 0 8px;
  font-family: ui-serif, Georgia, "Times New Roman", serif;
  font-size: 1.5rem;
}
p { margin: 0 0 16px; color: var(--muted); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
}
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
</head>
<body>
<main>
  <h1>You are offline</h1>
  <p>This page is not stored on this device. Reconnect to load the library. If you are already
  online, the portal is temporarily unreachable. The app shell (styles and scripts) and this notice
  are kept offline. If you opted in on You, recently opened reader pages may also be kept on this
  device; clear them from You or sign out before sharing the device.</p>
  <div class="actions">
    <a href="">Try again</a>
    <a href="/">Library</a>
  </div>
</main>
</body>
</html>`;

function offlineHeaders() {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

function isCacheableResponse(response) {
  if (!response || response.status !== 200 || !response.ok || response.type !== "basic") {
    return false;
  }
  if (response.redirected) return false;
  const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) return false;
  if ((response.headers.get("vary") || "").toLowerCase().includes("cookie")) return false;
  if (response.headers.get("set-cookie")) return false;
  const length = Number(response.headers.get("content-length") || "0");
  if (Number.isFinite(length) && length > MAX_ASSET_BYTES) return false;
  return true;
}

async function store(cache, request, response) {
  if (!isCacheableResponse(response)) return;
  try {
    await cache.put(request, response);
  } catch {
    return;
  }
  const keys = await cache.keys();
  if (keys.length <= MAX_ENTRIES) return;
  await Promise.all(keys.slice(0, keys.length - MAX_ENTRIES).map((key) => cache.delete(key)));
}

async function offlineResponse() {
  const cache = await caches.open(OFFLINE_CACHE);
  const cached = await cache.match(OFFLINE_KEY);
  if (cached) return cached;
  return new Response(OFFLINE_HTML, { status: 200, headers: offlineHeaders() });
}

async function recentReaderResponse(request) {
  if (!request.url.startsWith(self.location.origin)) return null;
  const url = new URL(request.url);
  if (!url.pathname.startsWith(RECENT_PREFIX)) return null;
  try {
    const cache = await caches.open(RECENT_CACHE);
    return (
      (await cache.match(request, { ignoreSearch: true })) ??
      (await cache.match(new Request(`${url.origin}${url.pathname}`), { ignoreSearch: true })) ??
      null
    );
  } catch {
    return null;
  }
}

async function networkThenOffline(request) {
  try {
    // Authenticated pages are dynamic and must never come from the browser's
    // HTTP cache when a connection exists; failing to the notice is honest.
    return await fetch(request, { cache: "no-store" });
  } catch {
    return (await recentReaderResponse(request)) ?? offlineResponse();
  }
}

async function cachedAsset(request) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(request.url);
  const immutable = url.pathname.startsWith(IMMUTABLE_PREFIX);

  if (immutable) {
    const cached = await cache.match(request);
    if (cached) return cached;
  }

  try {
    const response = await fetch(request);
    await store(cache, request, response.clone());
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return Response.error();
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(OFFLINE_CACHE);
      await cache.put(
        OFFLINE_KEY,
        new Response(OFFLINE_HTML, { status: 200, headers: offlineHeaders() }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, OFFLINE_CACHE, RECENT_CACHE]);
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && !keep.has(name))
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Content-origin capability URLs are never navigations on the app host; a
  // uniform 404 must reach the browser unchanged.
  if (url.pathname === "/c" || url.pathname.startsWith("/c/")) return;

  if (request.mode === "navigate" || request.destination === "document") {
    event.respondWith(networkThenOffline(request));
    return;
  }

  if (DEV) return;
  if (!url.pathname.startsWith(IMMUTABLE_PREFIX) && !CACHEABLE_PATHS.has(url.pathname)) return;
  event.respondWith(cachedAsset(request));
});
