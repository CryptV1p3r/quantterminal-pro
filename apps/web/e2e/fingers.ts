/** A phone for the specs: its screen, its browser and the fingers on it. */

import { devices, expect, type Locator, type Page } from '@playwright/test';

const { viewport, deviceScaleFactor, isMobile, hasTouch, userAgent } = devices['Pixel 7'];
/** For `test.use`. */
export const PHONE = { viewport, deviceScaleFactor, isMobile, hasTouch, userAgent };

export type At = readonly [x: number, y: number];

/** Fingers on the screen, sent through the DevTools protocol as the browser gets them on a phone. */
export async function fingersOn(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: readonly At[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x: Math.round(x), y: Math.round(y), id })) });
  /** Every finger from its first place to its second, a frame at a time. */
  const move = async (paths: readonly (readonly [from: At, to: At])[]) => {
    for (let i = 1; i <= paths.length; i++) await send('touchStart', paths.slice(0, i).map(([from]) => from));
    for (let step = 1; step <= 10; step++) {
      await send('touchMove', paths.map(([from, to]) => [from[0] + ((to[0] - from[0]) * step) / 10, from[1] + ((to[1] - from[1]) * step) / 10] as const));
      await page.waitForTimeout(16);
    }
    await send('touchEnd', []);
  };
  return {
    tap: async (at: At) => {
      await send('touchStart', [at]);
      await send('touchEnd', []);
    },
    drag: (from: At, to: At) => move([[from, to]]),
    pinch: move,
    /** Holds a finger still until `held` is through, then lifts it. */
    hold: async (at: At, held: () => Promise<void>) => {
      await send('touchStart', [at]);
      await held();
      await send('touchEnd', []);
    },
  };
}

/** Where an element is once the sheet it lies on has come to rest. */
export async function restingBox(locator: Locator) {
  let last: string | null = null;
  await expect
    .poll(async () => {
      const box = JSON.stringify(await locator.boundingBox());
      const still = box === last;
      last = box;
      return still;
    })
    .toBe(true);
  const box = await locator.boundingBox();
  if (box === null) throw new Error('not on screen');
  return box;
}
