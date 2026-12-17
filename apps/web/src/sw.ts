/**
 * The workstation's service worker (built by vite-plugin-pwa from this file, `/sw.js`).
 *
 * * **Offline.** Every built asset is precached at install: the app shell, the Rust/WASM core,
 *   DuckDB-WASM and its `json`/`parquet` extensions, the strategy worker. With the network off
 *   the workstation still opens, charts the bars kept in the browser lake (OPFS), computes
 *   indicators, keeps drawings (IndexedDB) and runs backtests. Pyodide (Python strategies,
 *   13 MB) is cached the first time it is used instead.
 * * **Push.** It shows the notifications the OMS sends for smart alerts (RFC 8291 encrypted,
 *   VAPID signed; the browser decrypts them) and focuses the workstation when one is clicked.
 *
 * It never caches the OMS's API: those are other origins, and live data is never served stale.
 */

import { addPlugins, cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: (string | { url: string; revision: string | null })[] };

// Precache downloads bypass the HTTP cache. A page loading while the worker installs requests
// the same modules; sharing one HTTP cache entry, a private window's in-memory cache (which
// refuses entries past a few MB) fails both reads, and the page's DuckDB compile aborts.
addPlugins([{ requestWillFetch: async ({ request }) => new Request(request, { cache: 'no-store' }) }]);

// Precached URLs match whatever their query string (workers and WASM are fetched with cache busters).
precacheAndRoute(self.__WB_MANIFEST, { ignoreURLParametersMatching: [/.*/] });
cleanupOutdatedCaches();
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html')));
registerRoute(
  ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith('/pyodide/'),
  new CacheFirst({ cacheName: 'quantterminal-pyodide' }),
);

// A new version takes over at once: the shell and its assets are always one consistent build.
self.addEventListener('install', () => {
  void self.skipWaiting();
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

interface PushMessage {
  title: string;
  body: string;
  tag?: string;
  data?: unknown;
}

self.addEventListener('push', (event) => {
  let message: PushMessage = { title: 'QuantTerminal', body: 'A smart alert fired.' };
  if (event.data !== null) {
    try {
      message = { ...message, ...(event.data.json() as Partial<PushMessage>) };
    } catch {
      message = { ...message, body: event.data.text() };
    }
  }
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      data: message.data ?? {},
      ...(message.tag === undefined ? {} : { tag: message.tag, renotify: true }),
    } as NotificationOptions),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      return open !== undefined ? open.focus() : self.clients.openWindow('/');
    }),
  );
});
