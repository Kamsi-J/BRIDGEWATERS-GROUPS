// Bridge Waters service worker.
// Keeps the app shell (pages, logo, icons) so the portal opens instantly and
// still shows its screen when the connection drops. Business data is NEVER cached
// here: calls to Supabase always go straight to the network.
//
// The web till (/till/) is kept in its own cache, every file of it, so the Park manager can open it
// and sell with no internet. Its sales are kept by the till itself (IndexedDB), not here.
const CACHE = 'bw-shell-v3';
const TILL = 'bw-till';
const SHELL = [
  './', './index.html', './events.html', './manifest.webmanifest',
  './assets/logo.png', './assets/logo-white.png', './assets/icon-192.png', './assets/icon-512.png'
];

// Fetch every web till file listed by the build (till/app/scripts/build-site.mjs). Best effort:
// the portal must still install if the till can't be fetched.
async function cacheTill() {
  try {
    const res = await fetch('./till/precache.json', { cache: 'no-store' });
    if (!res.ok) return;
    const { build, urls } = await res.json();
    const cache = await caches.open(TILL);
    const had = await cache.match('build');
    if (had && (await had.text()) === build) return;
    await cache.addAll(urls);
    await cache.put('build', new Response(build));
    // Drop files of older builds.
    const keep = new Set(urls.map(u => new URL(u, self.location.origin).href));
    for (const req of await cache.keys()) {
      if (!keep.has(req.url) && !req.url.endsWith('/build')) await cache.delete(req);
    }
  } catch (_) { /* no till in this deployment, or offline */ }
}

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(cacheTill).then(() => self.skipWaiting()));
});

// The till page asks for this after it loads, so a new till build is kept for offline use.
self.addEventListener('message', e => {
  if (e.data === 'cache-till') e.waitUntil(cacheTill());
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== TILL).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;          // fonts/CDN/Supabase: browser handles it

  // Web till: the page network first (a new build shows straight away), its files from the cache.
  if (url.pathname.startsWith('/till/')) {
    if (url.pathname === '/till/precache.json') return;
    if (req.mode === 'navigate') {
      e.respondWith(
        fetch(req).then(res => {
          if (res.ok) { const copy = res.clone(); caches.open(TILL).then(c => c.put('/till/', copy)); }
          return res;
        }).catch(() => caches.open(TILL).then(c => c.match('/till/')).then(r => r || Response.error()))
      );
      return;
    }
    e.respondWith(
      caches.open(TILL).then(c => c.match(req).then(hit => hit || fetch(req).then(res => {
        if (res.ok) c.put(req, res.clone());
        return res;
      })))
    );
    return;
  }

  // Pages: network first so a new deploy shows up straight away; cache if offline
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy));
        return res;
      }).catch(() => caches.match(req).then(r => r || caches.match('./index.html')))
    );
    return;
  }

  // Images/manifest: cache first, refresh in the background
  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
