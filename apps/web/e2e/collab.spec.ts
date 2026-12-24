import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';

import { SCREENSHOT_DIR, walk } from './fixtures.ts';
import { type Oms, type OmsUser, startOms } from './oms.ts';
import { pickTool, signInOms } from './shell.ts';

/**
 * Two people in one chart room on a real OMS: presence and shared cursors, co-drawing with
 * view/co-edit roles enforced, comment threads pinned to an exact (price, time) that stay on
 * it through zooming, and a WebRTC voice huddle that carries audio (Chrome's fake microphone).
 */

const BARS = walk({ symbol: 'BTCUSDT', venue: 'binance', count: 300, price: 68_000, seed: 11 });
const MINUTE = 60_000;

let oms: Oms;
let alice: OmsUser;
let bob: OmsUser;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  oms = await startOms({ name: 'collab', instruments: ['BTCUSDT'] });
  alice = await oms.user('alice', ['alice-paper']);
  bob = await oms.user('bob', ['bob-paper']);
});

test.afterAll(async () => {
  await oms?.stop();
});

async function desk(browser: Browser, who: OmsUser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, permissions: ['microphone'] });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({ name: 'btc.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(BARS)) });
  await expect(page.getByTestId('status')).toContainText('300 bars');
  await page.getByTestId('panel-collab').click();
  await expect(page.getByTestId('collab-connect-oms')).toBeVisible();
  await signInOms(page, oms.url, who.token);
  await expect(page.getByTestId('collab-me')).toContainText(`Signed in as ${who.name}`);
  return page;
}

/** A point of the chart's price area, as fractions of its size. */
async function at(page: Page, fx: number, fy: number) {
  const box = await page.getByTestId('chart-surface').first().boundingBox();
  if (box === null) throw new Error('no chart');
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

async function drag(page: Page, from: [number, number], to: [number, number]) {
  const a = await at(page, ...from);
  const b = await at(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
}

const pane = (page: Page) => page.getByTestId('chart-pane').first();

async function pins(page: Page): Promise<{ id: string; x: number; y: number }[]> {
  return JSON.parse((await pane(page).getAttribute('data-pins')) ?? '[]') as { id: string; x: number; y: number }[];
}

/** The exact price and time a comment anchor or thread carries. */
async function anchorOf(locator: Locator): Promise<{ price: number; time: number }> {
  return { price: Number(await locator.getAttribute('data-price')), time: Number(await locator.getAttribute('data-time')) };
}

/** Picks the chart at the page's comment pin and requires it to mean `anchor`. */
async function expectPinAt(page: Page, anchor: { price: number; time: number }) {
  const pin = (await pins(page))[0];
  const surface = await page.getByTestId('chart-surface').first().boundingBox();
  if (pin === undefined || surface === null) throw new Error('no pin on the chart');
  await page.getByTestId('comment-pick').click();
  await page.mouse.click(surface.x + pin.x, surface.y + pin.y);
  const picked = await anchorOf(page.getByTestId('comment-anchor'));
  expect(Math.abs(picked.time - anchor.time)).toBeLessThan(MINUTE / 2);
  expect(Math.abs(picked.price - anchor.price) / anchor.price).toBeLessThan(0.0005);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('comment-anchor')).toHaveCount(0);
}

test('shares a chart room: cursors, co-drawing with roles, pinned comments and a voice huddle', async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await desk(browser, alice);
  const b = await desk(browser, bob);

  // Alice opens a room on her chart and invites Bob as a viewer.
  await a.getByTestId('collab-room-name').fill('Morning desk');
  await a.getByTestId('collab-create').click();
  await expect(a.getByTestId('collab-room')).toHaveCount(1);
  await a.getByTestId('collab-join').click();
  await expect(a.getByTestId('collab-status')).toHaveAttribute('data-synced', 'true');
  await a.getByTestId('collab-invitee').selectOption({ label: 'bob' });
  await a.getByTestId('collab-invite-role').selectOption('view');
  await a.getByTestId('collab-invite').click();
  await expect(a.locator(`[data-testid="collab-member"][data-user="${bob.id}"]`)).toHaveAttribute('data-role', 'view');

  await b.getByTestId('collab-refresh').click();
  await expect(b.getByTestId('collab-room')).toHaveCount(1);
  await expect(b.getByTestId('collab-room')).toContainText('you viewer');
  await b.getByTestId('collab-join').click();
  await expect(b.getByTestId('collab-status')).toHaveAttribute('data-synced', 'true');
  for (const page of [a, b]) {
    await expect(page.getByTestId('collab-person')).toHaveCount(2);
    await expect(page.locator('[data-testid="collab-person"][data-name="alice"]')).toBeVisible();
    await expect(page.locator('[data-testid="collab-person"][data-name="bob"]')).toBeVisible();
  }

  // Alice's pointer shows on Bob's chart as her named crosshair.
  const hover = await at(a, 0.5, 0.4);
  await a.mouse.move(hover.x, hover.y);
  await a.mouse.move(hover.x + 8, hover.y + 4, { steps: 3 });
  await expect(pane(b)).toHaveAttribute('data-cursors', '1');

  // Co-drawing: Alice's trendline reaches Bob; Bob, a viewer, cannot draw on the room chart.
  await pickTool(a, 'trendline');
  await drag(a, [0.3, 0.6], [0.6, 0.3]);
  await expect(pane(a)).toHaveAttribute('data-drawings', '1');
  await expect(pane(b)).toHaveAttribute('data-drawings', '1');
  await pickTool(b, 'trendline');
  await drag(b, [0.2, 0.2], [0.4, 0.5]);
  await b.waitForTimeout(500);
  await expect(pane(b)).toHaveAttribute('data-drawings', '1');
  await expect(pane(a)).toHaveAttribute('data-drawings', '1');
  await expect(b.getByTestId('comment-pick')).toHaveCount(0);

  // Alice makes Bob a co-editor: his session rejoins with the new role and his drawing syncs.
  await a.locator(`[data-testid="collab-member"][data-user="${bob.id}"]`).getByTestId('collab-toggle-role').click();
  await expect(a.locator(`[data-testid="collab-member"][data-user="${bob.id}"]`)).toHaveAttribute('data-role', 'edit');
  await expect(b.getByTestId('collab-room')).toContainText('you co-editor', { timeout: 20_000 });
  await expect(b.getByTestId('collab-status')).toHaveAttribute('data-synced', 'true');
  await expect(b.getByTestId('comment-pick')).toBeVisible();
  await pickTool(b, 'fib');
  await drag(b, [0.25, 0.7], [0.55, 0.25]);
  await expect(pane(b)).toHaveAttribute('data-drawings', '2');
  await expect(pane(a)).toHaveAttribute('data-drawings', '2');

  // A comment thread anchored at an exact price and bar time.
  await a.getByTestId('comment-pick').click();
  const point = await at(a, 0.62, 0.45);
  await a.mouse.click(point.x, point.y);
  const anchor = await anchorOf(a.getByTestId('comment-anchor'));
  expect(anchor.price).toBeGreaterThan(0);
  await a.getByTestId('comment-text').fill('Liquidity sweep here: watch for a reclaim.');
  await a.getByTestId('comment-post').click();
  await expect(a.getByTestId('comment-thread')).toHaveCount(1);
  await expect(b.getByTestId('comment-thread')).toHaveCount(1);
  await expect(b.getByTestId('comment-message')).toHaveText('alice: Liquidity sweep here: watch for a reclaim.');
  // Both sides hold the exact anchor Alice picked.
  expect(await anchorOf(b.getByTestId('comment-thread'))).toEqual(anchor);
  expect(await anchorOf(a.getByTestId('comment-thread'))).toEqual(anchor);
  await expect.poll(async () => (await pins(a)).length).toBe(1);
  await expect.poll(async () => (await pins(b)).length).toBe(1);
  const before = (await pins(a))[0];
  if (before === undefined) throw new Error('no pin');
  const surface = await a.getByTestId('chart-surface').first().boundingBox();
  if (surface === null) throw new Error('no chart');
  // The pin sits where Alice clicked, and at the same place on Bob's identical chart.
  expect(Math.abs(surface.x + before.x - point.x)).toBeLessThan(12);
  expect(Math.abs(surface.y + before.y - point.y)).toBeLessThan(2);
  // Bob's chart is scrolled differently (he panned it as a viewer), yet his pin marks the
  // same price and time: picking at it reads back Alice's anchor.
  await expectPinAt(b, anchor);

  // Zoom in: the pin moves with the chart, and the pixel it moved to still means the same
  // price and time (picking there again reads back the thread's anchor).
  await a.mouse.move(surface.x + surface.width * 0.8, surface.y + surface.height * 0.5);
  await a.mouse.wheel(0, -600);
  await a.mouse.wheel(0, -600);
  await expect.poll(async () => Math.abs(((await pins(a))[0]?.x ?? before.x) - before.x)).toBeGreaterThan(20);
  await a.waitForTimeout(300);
  await expectPinAt(a, anchor);

  // Bob, now a co-editor, replies in the thread.
  await b.getByTestId('comment-reply').fill('Agreed, invalid below the sweep low.');
  await b.getByTestId('comment-reply-send').click();
  await expect(a.getByTestId('comment-message')).toHaveCount(2);
  await expect(a.getByTestId('comment-message').nth(1)).toHaveText('bob: Agreed, invalid below the sweep low.');

  // The desk's voice huddle: both microphones (Chrome's fake device) reach the other side.
  await a.getByTestId('huddle-join').click();
  await b.getByTestId('huddle-join').click();
  for (const page of [a, b]) {
    await expect(page.getByTestId('huddle-state')).toHaveAttribute('data-state', 'joined', { timeout: 20_000 });
    await expect(page.getByTestId('huddle-peer')).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByTestId('huddle-peer')).toHaveAttribute('data-connection', 'connected', { timeout: 30_000 });
    await expect.poll(async () => Number(await page.getByTestId('huddle-peer').getAttribute('data-bytes')), { timeout: 30_000 }).toBeGreaterThan(1_000);
  }
  await a.screenshot({ path: `${SCREENSHOT_DIR}/multiplayer-room.png` });

  await a.getByTestId('huddle-leave').click();
  await expect(b.getByTestId('huddle-peer')).toHaveCount(0, { timeout: 20_000 });

  // Alice removes Bob: the links between the two browsers end, not only those to the server.
  await a.getByTestId('huddle-join').click();
  for (const page of [a, b]) {
    await expect(page.getByTestId('huddle-peer')).toHaveAttribute('data-connection', 'connected', { timeout: 30_000 });
    await expect(page.getByTestId('collab-status')).toHaveAttribute('data-direct', '1', { timeout: 30_000 });
  }
  await a.locator(`[data-testid="collab-member"][data-user="${bob.id}"]`).getByRole('button', { name: 'Remove' }).click();
  await expect(a.getByTestId('huddle-peer')).toHaveCount(0, { timeout: 20_000 });
  await expect(a.getByTestId('collab-status')).toHaveAttribute('data-direct', '0', { timeout: 20_000 });
  await expect(b.getByTestId('huddle-peer')).toHaveCount(0, { timeout: 20_000 });
  // What Alice draws from here on stays with her.
  await pickTool(a, 'trendline');
  await drag(a, [0.2, 0.8], [0.4, 0.6]);
  await expect(pane(a)).toHaveAttribute('data-drawings', '3');
  await b.waitForTimeout(1_000);
  await expect(pane(b)).not.toHaveAttribute('data-drawings', '3');
  await a.context().close();
  await b.context().close();
});
