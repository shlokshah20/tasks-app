// Opens the app instantly from a saved copy, and shows notifications.
// Change VERSION with every release: phones then download all files together.
const VERSION = 'v37';
const FILES = ['./', 'style.css', 'config.js', 'shared.js', 'core.js', 'ui.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(VERSION)
    .then(cache => cache.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  event.respondWith(caches.open(VERSION)
    .then(cache => cache.match(event.request, { ignoreSearch: true }))
    .then(hit => hit || fetch(event.request)));
});

// The server sends the messages inside the push, encrypted for this device.
self.addEventListener('push', event => {
  let messages = [];
  try { messages = event.data ? event.data.json() : []; } catch (e) { /* shown as the plain message below */ }
  // iOS expects every push to show a notification.
  if (!messages.length) messages = [{ tag: 'plain', title: 'Check your tasks', body: 'Open the app to see your list.' }];
  event.waitUntil(Promise.all(messages.map(m =>
    self.registration.showNotification(m.title, { body: m.body || '', tag: m.tag, icon: 'icon-180.png', data: { id: m.id } }))));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const id = event.notification.data && event.notification.data.id;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async list => {
    if (!list.length) return self.clients.openWindow(id ? './#task=' + id : './');
    await list[0].focus();
    if (id) list[0].postMessage({ open: id });
  }));
});
