importScripts('config.js');

const API = self.CONFIG.API_BASE;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

// Apple's push service does not need a payload here: the server sends an empty push,
// and this worker fetches the pending reminders and shows them.
self.addEventListener('push', event => event.waitUntil(handlePush()));

async function handlePush() {
  let messages = [];
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (sub) {
      const res = await fetch(API + '/pending?endpoint=' + encodeURIComponent(sub.endpoint));
      if (res.ok) messages = await res.json();
      if (messages.length) {
        await fetch(API + '/ack', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint, ids: messages.map(m => m.id) })
        });
      }
    }
  } catch (e) { /* fall through to the generic notification */ }

  // iOS expects every push to show a notification, so always show one.
  if (!messages.length) {
    messages = [{ id: 'fallback-' + Date.now(), title: 'Check your tasks', body: 'Open the app to see your list.' }];
  }
  for (const m of messages) {
    await self.registration.showNotification(m.title, { body: m.body || '', tag: m.id });
  }
}

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('./'));
});
