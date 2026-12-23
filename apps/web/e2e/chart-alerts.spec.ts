/**
 * Alerts on what is on the chart: a trend line that is followed to the newest bar and when it is
 * moved, an indicator with a second condition beside it, and a line of the user's own indicator.
 */

import { expect, test, type Page } from '@playwright/test';

import { fingersOn, PHONE, restingBox } from './fingers.ts';
import { SCREENSHOT_DIR, walk } from './fixtures.ts';
import { addIndicators, openPanel, pickTool } from './shell.ts';

const HOUR = 3_600_000;
const rows = walk({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '1h', stepMs: HOUR, count: 300, price: 68_000, vol: 0.004, seed: 7 });
const last = rows.at(-1) as (typeof rows)[number];
const cents = (price: number) => Math.round(price * 100) / 100;
/** `count` hours after the first ones, each closing `step` above the one before. */
const after = (from: typeof last, count: number, step: number) =>
  Array.from({ length: count }, (_, i) => {
    const [open, close] = [cents(from.close + i * step), cents(from.close + (i + 1) * step)];
    return { ...from, ts_open: from.ts_open + (i + 1) * HOUR, open, close, high: Math.max(open, close) + 5, low: Math.min(open, close) - 5 };
  });

async function load(page: Page, bars: unknown[], name: string) {
  await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bars)) });
  await expect(page.getByTestId('status')).toHaveText(new RegExp(name.replace('.', '\\.')));
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(bars.length));
}

const alerts = (page: Page) => page.getByTestId('price-alert');
const surface = async (page: Page) => {
  const box = await page.getByTestId('chart-surface').first().boundingBox();
  if (box === null) throw new Error('the chart is not on screen');
  return (x: number, y: number) => ({ x: box.x + box.width * x, y: box.y + box.height * y });
};

test.setTimeout(60_000);

test.describe('on a computer', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.goto('/');
    await load(page, rows, 'first.json');
  });

  test('an alert on a trend line rings where the line is now, and goes quiet without it', async ({ page }) => {
    const pane = page.getByTestId('chart-pane');
    const at = await surface(page);
    await pickTool(page, 'trendline');
    const [from, to] = [at(0.35, 0.1), at(0.7, 0.16)];
    await page.mouse.click(from.x, from.y);
    await page.mouse.click(to.x, to.y);
    await page.getByTestId('drawing-alert').click();
    await expect(page.getByTestId('price-alert-condition')).toHaveValue('crossing');
    await expect(page.getByTestId('price-alert-against').locator('option:checked')).toHaveText(/^Trend line \([\d,.]+\)$/);
    // The line gives the price, so there is none to enter.
    await expect(page.getByTestId('price-alert-price')).toHaveCount(0);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/alert-trend-line-dialog.png` });
    await page.getByTestId('price-alert-save').click();
    await expect(pane).toHaveAttribute('data-alerts', '1');
    await expect(page.getByTestId('price-alert-dialog')).toHaveCount(0);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/alert-trend-line.png` });
    await openPanel(page, 'alerts');
    await expect(alerts(page)).toContainText('BTCUSDT crosses the trend line');
    await expect(alerts(page)).toContainText('Watching');

    // Without its line the alert waits; undo brings both back.
    await page.getByTestId('drawing-delete').click();
    await expect(alerts(page)).toContainText('Its drawing is not on a chart');
    await expect(pane).toHaveAttribute('data-alerts', '0');
    await page.keyboard.press('Control+z');
    await expect(alerts(page)).toContainText('Watching');
    await expect(alerts(page)).toHaveAttribute('data-fires', '0');

    // The market climbs through the line, whose right end is behind it by then.
    await load(page, [...rows, ...after(last, 12, 400)], 'second.json');
    await expect(alerts(page)).toHaveAttribute('data-fires', '1');
    await expect(alerts(page)).toHaveAttribute('data-active', 'false');
    await expect(page.getByText('BTCUSDT crosses the trend line').first()).toBeVisible();
  });

  test('an alert on an indicator waits for its second condition and for the bar to close', async ({ page }) => {
    await addIndicators(page, 'rsi', 'ema');
    await page.getByTestId('legend-indicator').filter({ hasText: 'RSI' }).click({ button: 'right' });
    await page.getByTestId('menu-indicator-alert').click();
    await expect(page.getByTestId('price-alert-source').locator('option:checked')).toHaveText('RSI 14');
    await expect(page.getByTestId('price-alert-price')).toHaveValue('70');
    await expect(page.getByTestId('price-alert-moment')).toHaveValue('close');
    await expect(page.getByTestId('price-alert-timeframe')).toHaveValue('1h');
    // An indicator is not on the price's scale: drawings and moves of the price are no choice.
    await expect(page.getByTestId('price-alert-condition').locator('option[value=rising]')).toHaveCount(0);
    await page.getByTestId('price-alert-condition').selectOption('crossing_up');

    await page.getByTestId('price-alert-more').click();
    await page.getByTestId('price-alert-against-1').selectOption({ label: 'EMA 9' });
    await page.getByTestId('price-alert-more').click();
    await expect(page.getByTestId('price-alert-clause')).toHaveCount(3);
    await page.getByTestId('price-alert-drop-2').click();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/alert-indicator-dialog.png` });
    await page.getByTestId('price-alert-save').click();
    await openPanel(page, 'alerts');
    await expect(alerts(page)).toContainText('BTCUSDT RSI 14 crosses up through 70 and the price is above EMA 9');
    await expect(alerts(page)).toContainText('at the close of each 1h bar');

    // The dialog opens on what was saved, the second condition included.
    await alerts(page).getByRole('button', { name: 'Edit' }).click();
    await expect(page.getByTestId('price-alert-condition-1')).toHaveValue('above');
    await expect(page.getByTestId('price-alert-against-1').locator('option:checked')).toHaveText('EMA 9');
    await page.keyboard.press('Escape');

    // A falling market first, then one that climbs until the RSI is past 70.
    const fell = after(last, 5, -150);
    await load(page, [...rows, ...fell], 'fell.json');
    await expect(alerts(page)).toHaveAttribute('data-fires', '0');
    // The alert keeps its inputs when the chart loses the indicator.
    await page.getByTestId('legend-indicator').filter({ hasText: 'RSI' }).click({ button: 'right' });
    await page.getByTestId('menu-indicator-remove').click();
    await load(page, [...rows, ...fell, ...after(fell.at(-1) as typeof last, 15, 260)], 'rose.json');
    await expect(alerts(page)).toHaveAttribute('data-fires', '1');
    await expect(alerts(page)).toContainText(/Reached .* at [\d,.]+/);
  });

  test("an alert on a line of the user's own indicator runs its code on every closed bar", async ({ page }) => {
    await openPanel(page, 'scripts');
    await page.getByTestId('script-file').setInputFiles({ name: 'Highest.pine', mimeType: 'text/plain', buffer: Buffer.from('//@version=6\nindicator("Highest", overlay = true)\nplot(ta.highest(high, 20)[1], "Top")') });
    await expect(page.getByTestId('script-picker')).toHaveText('Highest');
    await page.getByTestId('script-apply').click();
    await expect(page.getByTestId('script-run')).toBeVisible();
    await page.getByTestId('legend-indicator').click({ button: 'right' });
    await page.getByTestId('menu-indicator-alert').click();
    await expect(page.getByTestId('price-alert-against').locator('option:checked')).toHaveText('Highest');
    await page.getByTestId('price-alert-save').click();
    await openPanel(page, 'alerts');
    await expect(alerts(page)).toContainText('BTCUSDT crosses Highest');
    await page.waitForTimeout(500);
    await expect(alerts(page)).toHaveAttribute('data-fires', '0');
    await load(page, [...rows, ...after(last, 12, 400)], 'second.json');
    await expect(alerts(page)).toHaveAttribute('data-fires', '1');
  });
});

test.describe('on a phone', () => {
  test.use(PHONE);

  test('a line drawn with a finger gets an alert from the bar under it', async ({ page }) => {
    await page.goto('/');
    await page.locator('[data-testid=empty-state] input[type=file]').setInputFiles({ name: 'first.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
    await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(rows.length));
    const fingers = await fingersOn(page);
    const { width, height } = PHONE.viewport;
    await page.getByTestId('phone-draw').tap();
    await page.getByTestId('draw-sheet').getByTestId('tool-trendline').tap();
    const aim = page.getByTestId('touch-aim');
    await fingers.drag([width * 0.7, height * 0.5], [width * 0.4, height * 0.4]);
    await fingers.tap([width * 0.2, height * 0.7]);
    await expect(aim).toHaveAttribute('data-placed', '1');
    await fingers.drag([width * 0.3, height * 0.5], [width * 0.6, height * 0.5]);
    await fingers.tap([width * 0.2, height * 0.7]);
    await expect(aim).toHaveCount(0);
    await page.getByTestId('drawing-alert').tap();
    const dialog = page.getByTestId('price-alert-dialog');
    await expect(dialog.getByTestId('price-alert-against').locator('option:checked')).toHaveText(/^Trend line/);
    await dialog.getByTestId('price-alert-more').tap();
    const box = await restingBox(dialog);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-alert.png` });
    await dialog.getByTestId('price-alert-drop-1').tap();
    await dialog.getByTestId('price-alert-save').tap();
    await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-alerts', '1');
    await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-alert-line.png` });
  });
});
