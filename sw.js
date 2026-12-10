/* Minha Biblioteca v2.2 — service worker REMOVIDO.
   v2.1's offline cache got stuck on some phones: the app opened once,
   then every later load showed the browser's offline/error page until
   site data was cleared. The app no longer registers a service worker,
   so every load comes from the network.
   This file exists only to clean up: on activation it deletes every
   cache left by older versions and unregisters itself. */
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.registration.unregister())
  );
});
