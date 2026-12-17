/**
 * The service worker (`/sw.js`, built from `src/sw.ts`): registered in production builds once
 * the workstation has loaded, where it precaches the workstation for offline use and receives
 * Web Push. The
 * development server has no service worker; `pnpm build && pnpm preview` has one. The Tauri
 * desktop shell needs none: its release build serves the workstation from files bundled in the
 * application.
 */

let registered: Promise<ServiceWorkerRegistration> | null = null;
let announce: (registration: Promise<ServiceWorkerRegistration>) => void = () => undefined;
/** Settles with the registration once the page registers the worker. */
const announced = new Promise<ServiceWorkerRegistration>((resolve) => {
  announce = resolve;
});

/** Whether this page runs in the Tauri desktop shell. */
export function desktopShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Whether this page can have a service worker (secure context, production build). */
export function serviceWorkerAvailable(): boolean {
  return import.meta.env.PROD && typeof window !== 'undefined' && !desktopShell() && window.isSecureContext && 'serviceWorker' in navigator;
}

/** Registers the service worker once per page (the app does once it has loaded). */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (!serviceWorkerAvailable()) {
    return Promise.reject(
      new Error(
        desktopShell()
          ? 'the desktop app has no service worker, so Web Push is unavailable there (alerts still reach webhooks)'
          : 'the service worker runs in production builds on HTTPS or localhost (pnpm build && pnpm preview)',
      ),
    );
  }
  if (registered === null) {
    registered = navigator.serviceWorker.register('/sw.js', { scope: '/' });
    announce(registered);
  }
  return registered;
}

/** Resolves with the registration once a service worker is active (for Web Push). */
export function serviceWorker(): Promise<ServiceWorkerRegistration> {
  return registerServiceWorker().then(() => navigator.serviceWorker.ready);
}

/**
 * `bundled`: the desktop shell, which ships every asset and never needs the network.
 * `failed`: the browser refused to cache the build (a private window keeps Cache Storage in
 * memory and refuses large entries, or storage is full); the workstation still works online.
 */
export type OfflineState = 'unavailable' | 'installing' | 'ready' | 'failed' | 'bundled';

/** The offline state of a registration: ready once a worker is active (precaching done). */
function stateOf(reg: ServiceWorkerRegistration): OfflineState {
  if (reg.active !== null) return 'ready';
  if (reg.installing !== null || reg.waiting !== null) return 'installing';
  return 'failed';
}

/** The offline state known before any registration is looked at (no first-render flash). */
export function initialOfflineState(): OfflineState {
  if (desktopShell() && import.meta.env.PROD) return 'bundled';
  if (!serviceWorkerAvailable()) return 'unavailable';
  return navigator.serviceWorker.controller !== null ? 'ready' : 'installing';
}

/** Watches whether the workstation is cached for offline use. */
export function watchOffline(listener: (state: OfflineState) => void): () => void {
  if (desktopShell() && import.meta.env.PROD) {
    listener('bundled');
    return () => undefined;
  }
  if (!serviceWorkerAvailable()) {
    listener('unavailable');
    return () => undefined;
  }
  let live = true;
  const cleanups: (() => void)[] = [];
  const report = (state: OfflineState) => {
    if (live) listener(state);
  };
  report('installing');
  // A page that has been offline-ready before is controlled from its first request.
  if (navigator.serviceWorker.controller !== null) report('ready');
  announced
    .then((reg) => {
      const watch = (worker: ServiceWorker | null) => {
        if (worker === null) return;
        const onState = () => report(stateOf(reg));
        worker.addEventListener('statechange', onState);
        cleanups.push(() => worker.removeEventListener('statechange', onState));
      };
      watch(reg.installing);
      watch(reg.waiting);
      const onUpdate = () => watch(reg.installing);
      reg.addEventListener('updatefound', onUpdate);
      cleanups.push(() => reg.removeEventListener('updatefound', onUpdate));
      report(stateOf(reg));
    })
    .catch(() => report('failed'));
  return () => {
    live = false;
    for (const cleanup of cleanups) cleanup();
  };
}
