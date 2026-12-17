const CACHE_PREFIX = "tft-modular-shell-";
const CACHE_NAME = "tft-modular-shell-v4";
// Only document navigations use the SPA shell fallback; static assets keep
// their immutable cache policy and are never rewritten to index.html.
const SHELL_ROUTES = ["/", "/docs", "/app"];
// Vite replaces this list at build time with every generated JS/CSS/Wasm asset.
const PRECACHE = [
  "/",
  "/index.html",
  "/reference-mod.json",
  "/reference-mod.integrity.json",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/og-image.svg",
  "/fonts/Outfit-Variable.ttf",
  "/fonts/Sora-Variable.ttf",
  "/assets/engine_wasm_bg.wasm",
];

const IMMUTABLE_EXTENSIONS = /\.(?:css|js|mjs|wasm|woff2?|ttf|otf|png|jpe?g|gif|svg|ico)$/i;

function isSameOrigin(request) {
  return new URL(request.url).origin === self.location.origin;
}

function isImmutableAsset(request) {
  const url = new URL(request.url);
  return IMMUTABLE_EXTENSIONS.test(url.pathname) || url.pathname === "/reference-mod.json" || url.pathname === "/reference-mod.integrity.json";
}

function isShellRoute(request) {
  if (request.mode !== "navigate" && !(request.headers.get("accept") ?? "").includes("text/html")) return false;
  const pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  return SHELL_ROUTES.some((route) => route === "/" ? pathname === "/" : pathname === route || pathname.startsWith(`${route}/`));
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const copy = response.clone();
    await caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
  }
  return response;
}

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const copy = response.clone();
      await caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
    }
    return response;
  } catch {
    return (await caches.match(request)) ?? Response.error();
  }
}

async function shellFallback(request) {
  return (await caches.match(request)) ?? (await caches.match("/index.html")) ?? (await caches.match("/")) ?? Response.error();
}

async function navigationFirst(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const copy = response.clone();
      await caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", copy));
    }
    return response;
  } catch {
    return shellFallback(request);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(PRECACHE);
      await self.skipWaiting();
    } catch (error) {
      // A failed precache must not activate a partial shell.
      await caches.delete(CACHE_NAME);
      throw error;
    }
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") void self.skipWaiting();
  if (event.data?.type === "PURGE" && event.data.confirm === true) event.waitUntil(caches.delete(CACHE_NAME));
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || !isSameOrigin(event.request)) return;
  event.respondWith(isShellRoute(event.request) ? navigationFirst(event.request) : isImmutableAsset(event.request) ? cacheFirst(event.request) : networkFirst(event.request));
});
