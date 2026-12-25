/** Web Push from the OMS to this browser: subscribing, and ending it again. */

import { serviceWorker, serviceWorkerAvailable } from '../pwa.ts';
import { omsRequest, type OmsConnection } from '../screener/omsAlerts.ts';

function base64UrlBytes(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** Whether this browser can receive Web Push (service workers, PushManager, a secure context). */
export function pushSupported(): boolean {
  return serviceWorkerAvailable() && 'PushManager' in window;
}

/**
 * Subscribes this browser to the OMS's notifications: registers the service worker, asks for
 * permission, subscribes with the server's VAPID key and registers the subscription.
 */
export async function subscribeToPush(conn: OmsConnection, label: string): Promise<void> {
  if (!pushSupported()) throw new Error('this browser cannot receive push notifications here (it needs the production build on HTTPS or localhost)');
  const { public_key: key } = await omsRequest<{ public_key: string }>(conn, 'GET', '/v1/push/vapid');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('this browser blocks notifications for this page');
  const registration = await serviceWorker();
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlBytes(key) });
  await omsRequest(conn, 'POST', '/v1/push/subscriptions', { ...subscription.toJSON(), label });
}

async function subscriptionHere(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration('/');
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** Whether this browser is subscribed. */
export const pushSubscribed = (): Promise<boolean> => subscriptionHere().then((s) => s !== null);

/**
 * Ends the notifications of this browser, on the OMS and here. A subscription outlives the page
 * and the session, so signing out calls this. Without an answer from the OMS it ends here only:
 * the push service then refuses what the OMS sends.
 */
export async function unsubscribeFromPush(conn: OmsConnection): Promise<void> {
  const subscription = await subscriptionHere();
  if (subscription === null) return;
  await Promise.allSettled([omsRequest<void>(conn, 'DELETE', `/v1/push/subscriptions?endpoint=${encodeURIComponent(subscription.endpoint)}`), subscription.unsubscribe()]);
}
