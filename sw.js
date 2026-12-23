/**
 * Service worker de PIXORA: permite usar la app sin conexión.
 * Estrategia: precache del "app shell" + red primero (caché si no hay conexión). Cambia VERSION al publicar cambios.
 */
const VERSION = 'pixora-v1.17.1';
const SHELL = [
  './',
  './index.html',
  './privacidad.html',
  './manifest.webmanifest',
  './css/styles.css',
  './js/app.js',
  './js/utils.js',
  './js/history.js',
  './js/storage.js',
  './js/ui.js',
  './js/viewport.js',
  './js/palettes.js',
  './js/exporter.js',
  './js/imageProcessing.js',
  './js/drawMode.js',
  './js/cbnMode.js',
  './js/animation.js',
  './js/timelapse.js',
  './js/speedart.js',
  './js/layers.js',
  './js/aseprite.js',
  './js/pro.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // Red primero: con conexión siempre se usa la versión más reciente de todos
  // los archivos a la vez (evita mezclar HTML nuevo con JS viejo). Sin
  // conexión se usa la copia guardada.
  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          event.waitUntil(caches.open(VERSION).then((c) => c.put(req, copy)));
        }
        return res;
      })
      .catch(async () => {
        const cache = await caches.open(VERSION);
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
        return Response.error();
      })
  );
});
