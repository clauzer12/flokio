// Flokio PWA Service Worker - Network-First with Offline Cache Fallback (v24)
const CACHE_NAME = 'flokio-cache-v24';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './master.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/app.js?v=24',
  './js/db.js',
  './js/db.js?v=24',
  './assets/icons/flokio_mascot.jpg'
];

// Install Event: Pre-cache App Shell & langsung aktifkan
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE).catch(() => {});
    }).then(() => self.skipWaiting())
  );
});

// Activate Event: Hapus semua cache versi lama secara otomatis
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keyList) => {
      return Promise.all(
        keyList.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Fetch Event: Network-First (selalu ambil versi terbaru saat online, fallback cache hanya saat offline)
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  // Jangan pernah cache request API Supabase agar data cloud selalu realtime
  if (event.request.url.includes('supabase.co')) return;

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      })
      .catch(() => {
        return caches.match(event.request).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse;
          if (event.request.mode === 'navigate') {
            return caches.match('./index.html');
          }
        });
      })
  );
});
