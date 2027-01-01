// Unified Service Worker: OneSignal Web Push + PWA offline fallback.
try { importScripts('https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js'); } catch (e) {}

var CACHE = 'nprc-v35';
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(['/', '/fund.html', '/icons/icon-192.png?v=2']); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  if (e.request.mode !== 'navigate') return;
  var path = new URL(e.request.url).pathname;
  if (path === '/fund.html') {
    // Serve cached Club Fund instantly, refresh in background for next open
    e.respondWith(caches.match('/fund.html').then(function (cached) {
      var net = fetch(e.request).then(function (res) {
        if (res && res.ok) caches.open(CACHE).then(function (c) { c.put('/fund.html', res.clone()); });
        return res;
      }).catch(function () { return cached; });
      return cached || net;
    }));
    return;
  }
  e.respondWith(fetch(e.request).then(function (res) {
    var copy = res.clone();
    if (res.ok && (path === '/' || path === '/index.html')) caches.open(CACHE).then(function (c) { c.put('/', copy); });
    // GitHub having a bad day (5xx error page): show the last saved copy of the site instead
    if (res.status >= 500) return caches.match('/').then(function (c) { return c || res; });
    return res;
  }).catch(function () { return caches.match('/'); }));
});
