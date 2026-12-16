/*
 * QuantTerminal Pro push service worker: shows the notifications the OMS sends for smart alerts
 * (RFC 8291 encrypted, VAPID signed; the browser decrypts them) and focuses the workstation when
 * one is clicked. It caches nothing and handles no fetches.
 */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let message = { title: 'QuantTerminal', body: 'A smart alert fired.' };
  if (event.data) {
    try {
      message = { ...message, ...event.data.json() };
    } catch {
      message = { ...message, body: event.data.text() };
    }
  }
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      data: message.data ?? {},
      renotify: Boolean(message.tag),
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      return open ? open.focus() : self.clients.openWindow('/');
    }),
  );
});
