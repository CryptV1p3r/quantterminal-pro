import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Browser, chromium, expect, type Page, test } from '@playwright/test';

import { SCREENSHOT_DIR, swingDaily } from './fixtures.ts';
import { type Oms, type OmsUser, startOms } from './oms.ts';
import { openPanel, pickTool, setIndicators, signInOms, signOutOms } from './shell.ts';

/**
 * Offline-first workstation: the production build's service worker caches the app, so with the
 * network off a reload still opens it, charts the bars kept in the browser lake (OPFS), keeps
 * drawings (the workspace document in IndexedDB), computes indicators and runs backtests on the
 * Rust/WASM core. Signed in, paper orders and drawings made offline wait in the workspace
 * document and merge into the account (and every other device) by the CRDT on reconnect; the
 * OMS places each queued order once, on its paper venue.
 */

const BARS = swingDaily(1500);
const LAST = BARS[BARS.length - 1]!.close;

let oms: Oms;
let erin: OmsUser;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  oms = await startOms({ name: 'offline', instruments: ['SWING'] });
  erin = await oms.user('erin', ['erin-paper']);
  await oms.book('SWING', [[LAST - 0.5, 5]], [[LAST + 0.5, 5]]);
});

test.afterAll(async () => {
  await oms?.stop();
});

const pane = (page: Page) => page.getByTestId('chart-pane').first();

async function drawTrendline(page: Page, from: [number, number], to: [number, number]) {
  const box = await page.getByTestId('chart-surface').first().boundingBox();
  if (box === null) throw new Error('no chart');
  const at = ([fx, fy]: [number, number]) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });
  const a = at(from);
  const b = at(to);
  await pickTool(page, 'trendline');
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
}

async function loadBars(page: Page) {
  await page.getByTestId('file-input').setInputFiles({ name: 'swing.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(BARS)) });
  await expect(page.getByTestId('status')).toHaveText('1500 bars · SWING@sim 1d · swing.json');
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 1500 bars saved in this browser', { timeout: 30_000 });
}

test('opens, charts, keeps drawings, computes indicators and backtests with the network off', async ({}, info) => {
  test.setTimeout(180_000);
  // A browser profile on disk, as an installed PWA has (Playwright's default contexts are like
  // private windows, whose storage lives in memory).
  const profile = await mkdtemp(join(tmpdir(), 'qt-offline-profile-'));
  const { channel, baseURL } = info.project.use;
  const context = await chromium.launchPersistentContext(profile, {
    ...(channel === undefined ? {} : { channel }),
    ...(baseURL === undefined ? {} : { baseURL }),
    viewport: { width: 1500, height: 1000 },
  });
  try {
    await offlineWorkstation(context.pages()[0] ?? (await context.newPage()));
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

async function offlineWorkstation(page: Page) {
  const context = page.context();
  await page.goto('/');
  await page.getByTestId('panel-workspace').click();
  // The service worker has precached the whole build and controls the page.
  await expect(page.getByTestId('pwa-state')).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await loadBars(page);
  await expect(page.getByTestId('workspace-sync')).toHaveAttribute('data-loaded', 'true');
  await drawTrendline(page, [0.3, 0.6], [0.6, 0.3]);
  await expect(pane(page)).toHaveAttribute('data-drawings', '1');

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('1500 bars · SWING@sim 1d', { timeout: 60_000 });
  await openPanel(page, 'workspace');
  await expect(page.getByTestId('network-state')).toHaveAttribute('data-online', 'false');
  await expect(page.getByTestId('pwa-state')).toHaveAttribute('data-state', 'ready');
  await expect(pane(page)).toHaveAttribute('data-drawings', '1');
  await expect(page.getByTestId('chart-pane').locator('canvas').first()).toBeVisible();

  // Drawings made offline persist too.
  await drawTrendline(page, [0.2, 0.3], [0.5, 0.7]);
  await expect(pane(page)).toHaveAttribute('data-drawings', '2');

  // Indicators from the Rust/WASM core.
  await setIndicators(page, 'bbands');
  await expect(pane(page)).toHaveAttribute('data-indicator-lines', '3');
  await expect(page.getByTestId('indicator-error')).toHaveCount(0);

  // An own script, from an example to the chart: the editor and its worker are cached too.
  await openPanel(page, 'scripts');
  await page.locator('[data-testid="script-sample"][data-sample="bands"]').click();
  await page.getByTestId('script-apply').click();
  await expect(page.getByTestId('script-run')).toHaveAttribute('data-bars', '1500');
  await expect(page.getByTestId('legend-indicator')).toHaveCount(2);

  // A backtest on the cached WASM core in the strategy worker.
  await page.getByTestId('panel-tester').click();
  await page.getByTestId('tester-run').click();
  await expect(page.getByTestId('tester-overview')).toBeVisible({ timeout: 60_000 });
  expect(Number(await page.getByTestId('tester-trades').textContent())).toBeGreaterThan(0);
  await expect(page.getByTestId('tester-hash')).toHaveAttribute('title', /^[0-9a-f]{64}$/);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/offline-pwa.png` });

  // Offline reloads keep both drawings.
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('1500 bars · SWING@sim 1d', { timeout: 60_000 });
  await expect(pane(page)).toHaveAttribute('data-drawings', '2');
  await context.setOffline(false);
}

async function device(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('lake-status')).toContainText('Lake:', { timeout: 60_000 });
  await loadBars(page);
  await page.getByTestId('panel-workspace').click();
  await signInOms(page, oms.url, erin.token);
  await expect(page.getByTestId('workspace-me')).toContainText('Signed in as erin');
  await expect(page.getByTestId('workspace-sync')).toHaveAttribute('data-state', 'synced', { timeout: 30_000 });
  return page;
}

test('merges paper orders and drawings made offline when the network returns', async ({ browser }) => {
  test.setTimeout(180_000);
  const laptop = await device(browser);
  const phone = await device(browser);

  // Online, a drawing reaches the other device through the account's workspace.
  await drawTrendline(laptop, [0.3, 0.6], [0.6, 0.3]);
  await expect(pane(laptop)).toHaveAttribute('data-drawings', '1');
  await expect(pane(phone)).toHaveAttribute('data-drawings', '1');

  // Offline: the laptop queues a paper bracket and draws; nothing reaches the server yet.
  await laptop.context().setOffline(true);
  await expect(laptop.getByTestId('workspace-sync')).toHaveAttribute('data-state', 'offline', { timeout: 40_000 });
  await expect(laptop.getByTestId('network-state')).toHaveAttribute('data-online', 'false');
  await expect(laptop.getByTestId('ticket-account')).toHaveValue('erin-paper');
  await expect(laptop.getByTestId('ticket-entry')).not.toHaveValue('');
  await laptop.getByTestId('ticket-queue').click();
  await expect(laptop.getByTestId('ticket-note')).toHaveText('queued: the OMS places it when this workspace syncs');
  const queued = laptop.getByTestId('queued-order');
  await expect(queued).toHaveCount(1);
  await expect(queued).toHaveAttribute('data-status', 'queued');
  await drawTrendline(laptop, [0.2, 0.3], [0.5, 0.7]);
  await expect(pane(laptop)).toHaveAttribute('data-drawings', '2');
  // The phone, online all along, draws too.
  await drawTrendline(phone, [0.4, 0.2], [0.7, 0.5]);
  await expect(pane(phone)).toHaveAttribute('data-drawings', '2');
  await laptop.waitForTimeout(1_000);
  await expect(pane(phone)).toHaveAttribute('data-drawings', '2');
  const before = await oms.request<{ order: { order_id: string } }[]>('GET', '/v1/brackets', undefined, erin.token);
  expect(before.filter((b) => b.order.order_id.startsWith('ws-'))).toEqual([]);

  // Back online: the CRDT merges both sides and the OMS places the queued bracket once.
  await laptop.context().setOffline(false);
  await expect(laptop.getByTestId('workspace-sync')).toHaveAttribute('data-state', 'synced', { timeout: 40_000 });
  await expect(queued).toHaveAttribute('data-status', 'placed', { timeout: 20_000 });
  const orderId = (await queued.getAttribute('data-order-id')) ?? '';
  expect(orderId).toMatch(/^ws-[0-9a-f]{24}$/);
  const bracket = await oms.request<{ order: Record<string, unknown>; terminal: boolean }>('GET', `/v1/brackets/${orderId}`, undefined, erin.token);
  expect(bracket.order).toMatchObject({ order_id: orderId, account_id: 'erin-paper', venue: 'paper', symbol: 'SWING', side: 'BUY', qty: 1 });
  for (const page of [laptop, phone]) {
    await expect(pane(page)).toHaveAttribute('data-drawings', '3');
  }
  await expect(phone.getByTestId('queued-order')).toHaveAttribute('data-status', 'placed');
  await laptop.screenshot({ path: `${SCREENSHOT_DIR}/offline-reconcile.png` });

  // The merged queue is placed exactly once, however often the documents sync again.
  await laptop.reload();
  await openPanel(laptop, 'workspace');
  await expect(laptop.getByTestId('queued-order')).toHaveAttribute('data-status', 'placed');
  const after = await oms.request<{ order: { order_id: string } }[]>('GET', '/v1/brackets', undefined, erin.token);
  expect(after.map((b) => b.order.order_id).filter((id) => id.startsWith('ws-'))).toEqual([orderId]);

  // The account's workspace closes with the session and is there again after the next sign-in.
  if ((await laptop.getByTestId('oms-menu').getAttribute('data-status')) !== 'connected') await signInOms(laptop, oms.url, erin.token);
  await expect(pane(laptop)).toHaveAttribute('data-drawings', '3');
  await signOutOms(laptop);
  await expect(laptop.getByTestId('queued-order')).toHaveCount(0);
  await expect(pane(laptop)).toHaveAttribute('data-drawings', '0');
  await signInOms(laptop, oms.url, erin.token);
  await expect(laptop.getByTestId('queued-order')).toHaveCount(1);
  await expect(pane(laptop)).toHaveAttribute('data-drawings', '3');
  await laptop.context().close();
  await phone.context().close();
});
