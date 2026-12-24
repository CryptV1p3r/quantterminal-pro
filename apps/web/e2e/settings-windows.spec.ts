/** Settings windows beside the chart: moved by their title bar, never over the edge, with the chart in reach behind them. */

import { expect, test, type Locator, type Page } from '@playwright/test';

import { restingBox } from './fingers.ts';
import { SCREENSHOT_DIR, walk } from './fixtures.ts';
import { addIndicators, openPage } from './shell.ts';

/** Where it lies once it has finished opening. */
const box = restingBox;

/** Drags the window by its title to have its top left corner at `x`, `y`. */
async function moveTo(page: Page, window: Locator, x: number, y: number) {
  const from = await box(window);
  await page.mouse.move(from.x + 60, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + 60 + (x - from.x) / 2, from.y + 20 + (y - from.y) / 2, { steps: 5 });
  await page.mouse.move(x + 60, y + 20, { steps: 5 });
  await page.mouse.up();
}
const cornerOf = async (window: Locator) => {
  const { x, y } = await box(window);
  return [Math.round(x), Math.round(y)];
};

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const rows = walk({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '1h', stepMs: 3_600_000, count: 600, price: 68_000, vol: 0.004, seed: 7 });
  await page.getByTestId('file-input').setInputFiles({ name: 'bars.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', '600');
});

const openChartSettings = async (page: Page) => {
  await page.getByTestId('chart-surface').click({ button: 'right', position: { x: 200, y: 620 } });
  await page.getByTestId('menu-chart-settings').click();
};

test('the chart settings are moved out of the way and the chart stays in use', async ({ page }) => {
  const window = page.getByTestId('chart-settings');
  await openChartSettings(page);
  const first = await cornerOf(window);

  await moveTo(page, window, 700, 300);
  expect(await cornerOf(window)).toEqual([700, 300]);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-settings-moved.png` });
  await moveTo(page, window, 90, 140);
  expect(await cornerOf(window)).toEqual([90, 140]);

  // Changes show at once, and the chart behind it scrolls without closing the window.
  const range = () => page.getByTestId('chart-surface').getAttribute('data-range-from');
  const before = await range();
  await page.mouse.move(1000, 500);
  await page.mouse.wheel(0, -600);
  await expect.poll(range).not.toBe(before);
  await page.mouse.down();
  await page.mouse.move(900, 500, { steps: 4 });
  await page.mouse.up();
  await expect(window).toBeVisible();

  // Pulled past the edges it stops there, and a smaller page takes it along.
  await moveTo(page, window, -400, -400);
  expect(await cornerOf(window)).toEqual([8, 8]);
  await moveTo(page, window, 3000, 3000);
  const { width, height } = await box(window);
  expect(await cornerOf(window)).toEqual([Math.round(1440 - width - 8), Math.round(900 - height - 8)]);
  await page.setViewportSize({ width: 1100, height: 760 });
  await expect.poll(async () => (await box(window)).x + (await box(window)).width).toBeLessThanOrEqual(1100 - 7);
  expect((await box(window)).y + (await box(window)).height).toBeLessThanOrEqual(760 - 7);
  await page.setViewportSize({ width: 1440, height: 900 });

  // It opens again where it was left.
  await moveTo(page, window, 120, 200);
  await page.getByTestId('settings-done').click();
  await expect(window).toHaveCount(0);
  await openChartSettings(page);
  expect(await cornerOf(window)).toEqual([120, 200]);
  expect(first).not.toEqual([120, 200]);
  await page.keyboard.press('Escape');
  await expect(window).toHaveCount(0);
});

test('an indicator is set up while its chart is moved, and its window goes with it', async ({ page }) => {
  await addIndicators(page, 'ema', 'rsi');
  const rows = page.getByTestId('legend-indicator');
  const window = page.getByTestId('indicator-settings');
  await rows.nth(0).hover();
  await rows.nth(0).getByTestId('legend-indicator-settings').click();
  await moveTo(page, window, 900, 480);
  await page.getByTestId('param-period').fill('50');
  await expect(rows.nth(0)).toContainText('EMA 50');

  // The arrow keys belong to the field while it is being typed in, and to the chart after a click on it.
  const from = () => page.getByTestId('chart-surface').getAttribute('data-range-from');
  await page.mouse.click(500, 420);
  const start = await from();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect.poll(from).not.toBe(start);
  await expect(window).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/indicator-settings-moved.png` });

  // The other indicator's settings take its place; removing that indicator closes them.
  await rows.nth(1).hover();
  await rows.nth(1).getByTestId('legend-indicator-settings').click();
  await expect(window).toHaveAttribute('data-indicator', 'rsi');
  expect(await cornerOf(window)).toEqual([900, 480]);
  await rows.nth(1).hover();
  await rows.nth(1).getByTestId('legend-indicator-remove').click();
  await expect(window).toHaveCount(0);

  // So does a page in front of the chart.
  await rows.nth(0).hover();
  await rows.nth(0).getByTestId('legend-indicator-settings').click();
  await expect(window).toBeVisible();
  await openPage(page, 'heatmap');
  await expect(window).toHaveCount(0);
});
