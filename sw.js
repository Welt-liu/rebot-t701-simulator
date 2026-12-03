const VERSION = '__ASSET_VERSION__';
const SCOPE = new URL(self.registration.scope);
const PREFIX = `t701:${SCOPE.pathname}:`;
const CACHE = `${PREFIX}${VERSION}`;
const ASSETS = `${SCOPE.pathname}assets/${VERSION}/`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.all([
    self.clients.claim(),
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key.startsWith(PREFIX) && key !== CACHE).map((key) => caches.delete(key)),
    )),
  ]));
});

function isAsset(url) {
  return url.origin === SCOPE.origin && url.pathname.startsWith(ASSETS);
}

async function cacheFirst(request, event) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok) event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
  return response;
}

self.addEventListener('fetch', (event) => {
  if (event.request.method === 'GET' && isAsset(new URL(event.request.url))) {
    event.respondWith(cacheFirst(event.request, event));
  }
});

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'CACHE_RUNTIME' || !Array.isArray(event.data.urls)) return;
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      await Promise.allSettled([...new Set(event.data.urls)].map(async (value) => {
        const url = new URL(value);
        if (!isAsset(url) || await cache.match(url.href)) return;
        const response = await fetch(url.href, { cache: 'force-cache' });
        if (response.ok) await cache.put(url.href, response);
      }));
    } finally {
      event.ports[0]?.postMessage({ type: 'CACHE_READY' });
    }
  })());
});
