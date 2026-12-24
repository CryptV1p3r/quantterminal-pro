import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pushSubscribed, unsubscribeFromPush } from './push.ts';

const conn = { url: 'http://127.0.0.1:8710', token: 'example' };
const endpoint = 'https://push.example/send/abc?x=1';

let subscribed: boolean;
let asked: { url: string; method: string | undefined }[];

beforeEach(() => {
  subscribed = true;
  asked = [];
  const subscription = { endpoint, unsubscribe: () => Promise.resolve(((subscribed = false), true)) };
  const registration = { pushManager: { getSubscription: () => Promise.resolve(subscribed ? subscription : null) } };
  vi.stubEnv('PROD', true);
  vi.stubGlobal('window', { isSecureContext: true, PushManager: class {} });
  vi.stubGlobal('navigator', { serviceWorker: { getRegistration: () => Promise.resolve(registration) } });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    asked.push({ url, method: init.method });
    return Promise.resolve(new Response(null, { status: 204 }));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('ending push notifications in this browser', () => {
  it('removes the subscription here and on the OMS', async () => {
    expect(await pushSubscribed()).toBe(true);
    await unsubscribeFromPush(conn);
    expect(asked).toEqual([{ url: `http://127.0.0.1:8710/v1/push/subscriptions?endpoint=${encodeURIComponent(endpoint)}`, method: 'DELETE' }]);
    expect(await pushSubscribed()).toBe(false);
  });

  it('removes it here even when the OMS does not answer', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('no network')));
    await unsubscribeFromPush(conn);
    expect(subscribed).toBe(false);
  });

  it('asks nothing of the OMS when there is none', async () => {
    subscribed = false;
    await unsubscribeFromPush(conn);
    expect(asked).toEqual([]);
  });

  it('does nothing where there is no service worker', async () => {
    vi.stubEnv('PROD', false);
    expect(await pushSubscribed()).toBe(false);
    await unsubscribeFromPush(conn);
    expect(asked).toEqual([]);
  });
});
