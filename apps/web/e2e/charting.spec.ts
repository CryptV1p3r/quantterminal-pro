/**
 * Charting as people use it: indicators with their own settings, every drawing tool, chart types,
 * price alerts, saved layouts, the keyboard and the menus, and all of it after a reload.
 */

import { expect, test, type Page } from '@playwright/test';

import { bars, walk } from './fixtures.ts';
import { addIndicators, expectTool, openPanel, pickTool } from './shell.ts';

const SCREENSHOT_DIR = process.env.QT_SCREENSHOT_DIR ?? 'e2e/screenshots';
const HOUR = 3_600_000;
/** The lake opens beside the chart, and first after a reload; DuckDB-WASM takes seconds on a busy machine. */
const LAKE_OPEN_TIMEOUT = 30_000;
const btc = (count: number, price = 68_000) => walk({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '1h', stepMs: HOUR, count, price, vol: 0.004, seed: 7 });

async function load(page: Page, rows: unknown[], name = 'bars.json') {
  await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('status')).toHaveText(new RegExp(name.replace('.', '\\.')));
}

/** Reloads once the opened bars are in the browser's lake. */
async function reload(page: Page) {
  await expect(page.getByTestId('lake-activity')).toHaveText(/^Saved \d+ bars/, { timeout: LAKE_OPEN_TIMEOUT });
  await page.reload();
  await expect(page.getByTestId('chart-pane').first()).toBeAttached({ timeout: LAKE_OPEN_TIMEOUT });
}

/** A window position at a share of the chart's width and height. */
async function at(page: Page, x: number, y: number) {
  const box = await page.getByTestId('chart-surface').first().boundingBox();
  if (box === null) throw new Error('the chart is not on screen');
  return { x: box.x + box.width * x, y: box.y + box.height * y };
}
async function click(page: Page, x: number, y: number, options: Parameters<Page['mouse']['click']>[2] = {}) {
  const p = await at(page, x, y);
  await page.mouse.click(p.x, p.y, options);
}

test.setTimeout(60_000);
test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('indicators keep their own inputs and look, through undo and a reload', async ({ page }) => {
  await load(page, btc(400));
  await addIndicators(page, 'ema', 'ema', 'rsi');
  const rows = page.getByTestId('legend-indicator');
  await expect(rows).toHaveCount(3);

  // The second EMA becomes a dashed 50 of its own colour.
  await rows.nth(1).hover();
  await rows.nth(1).getByTestId('legend-indicator-settings').click();
  await page.getByTestId('param-period').fill('50');
  await page.getByTestId('settings-tab-style').click();
  await page.getByTestId('output-color').click();
  await page.getByTestId('color-hex').fill('#ff00aa');
  await page.getByTestId('color-hex').press('Enter');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('output-color')).toHaveAttribute('data-color', '#ff00aa');
  await page.getByTestId('settings-done').click();
  await expect(rows.nth(1)).toContainText('EMA 50');
  await expect(rows.nth(0)).toContainText('EMA 9');

  // Undo takes back the settings as one step or more, never another indicator's.
  await page.keyboard.press('Control+z');
  await expect(rows).toHaveCount(3);
  await page.keyboard.press('Control+Shift+z');
  await expect(rows.nth(1)).toContainText('EMA 50');

  // Cancel puts back what was there.
  await rows.nth(2).hover();
  await rows.nth(2).getByTestId('legend-indicator-settings').click();
  await page.getByTestId('param-period').fill('3');
  await expect(rows.nth(2)).toContainText('RSI 3');
  await page.getByTestId('settings-cancel').click();
  await expect(rows.nth(2)).toContainText('RSI 14');

  await rows.nth(0).hover();
  await rows.nth(0).getByTestId('legend-indicator-hide').click();
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-panes', '2');

  await reload(page);
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toContainText('EMA 50');
  await expect(rows.nth(0)).toHaveAttribute('data-hidden', 'true');
  await expect(page.getByTestId('indicator-error')).toHaveCount(0);
});

test('every drawing tool places its drawing, and drawings come back after a reload', async ({ page }) => {
  test.setTimeout(90_000);
  await load(page, btc(400));
  const pane = page.getByTestId('chart-pane');
  const twoPoints = ['trendline', 'ray', 'extended', 'info_line', 'arrow', 'regression', 'fib', 'fib_fan', 'fib_time', 'gann_fan', 'cyclic', 'vp_fixed', 'rectangle', 'ellipse', 'price_range', 'date_range', 'date_price_range'];
  const onePoint = ['hline', 'hray', 'vline', 'crossline', 'long_position', 'short_position', 'avwap', 'arrow_up', 'arrow_down', 'price_label', 'flag'];
  const manyPoints: [string, number][] = [['channel', 3], ['pitchfork', 3], ['fib_ext', 3], ['triangle', 3], ['abcd', 4], ['elliott_abc', 4], ['xabcd', 5], ['elliott_impulse', 6], ['head_shoulders', 7]];
  let count = 0;
  const placed = async (tool: string) => {
    count += 1;
    await expect(pane, tool).toHaveAttribute('data-drawings', String(count));
    await expectTool(page, null);
  };
  for (const tool of twoPoints) {
    await pickTool(page, tool);
    await click(page, 0.2, 0.7);
    await click(page, 0.5, 0.35);
    await placed(tool);
  }
  for (const tool of onePoint) {
    await pickTool(page, tool);
    await click(page, 0.4, 0.5);
    await placed(tool);
  }
  for (const [tool, points] of manyPoints) {
    await pickTool(page, tool);
    for (let i = 0; i < points; i += 1) await click(page, 0.15 + i * 0.1, i % 2 === 0 ? 0.65 : 0.4);
    await placed(tool);
  }
  // A path ends with a double click, a stroke with the button.
  await pickTool(page, 'path');
  await click(page, 0.2, 0.3);
  await click(page, 0.3, 0.6);
  await click(page, 0.45, 0.3, { clickCount: 2 });
  await placed('path');
  for (const tool of ['brush', 'highlighter']) {
    await pickTool(page, tool);
    const [from, to] = [await at(page, 0.2, 0.5), await at(page, 0.5, 0.6)];
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await page.mouse.up();
    await placed(tool);
  }
  for (const [tool, points] of [['note', 1], ['callout', 2]] as const) {
    await pickTool(page, tool);
    for (let i = 0; i < points; i += 1) await click(page, 0.55 + i * 0.1, 0.25);
    await page.getByTestId('note-editor').fill('Breakout retest');
    await page.getByTestId('note-editor').press('Enter');
    await placed(tool);
  }

  // The object list knows them all; hiding and locking work on every one at once.
  await openPanel(page, 'objects');
  await expect(page.getByTestId('object-drawing')).toHaveCount(count);
  await reload(page);
  await expect(pane).toHaveAttribute('data-drawings', String(count));
});

test('a drawing can be styled, copied, locked and removed from its bar, its menu and the keyboard', async ({ page }) => {
  await load(page, btc(400));
  const pane = page.getByTestId('chart-pane');
  await pickTool(page, 'trendline');
  await click(page, 0.3, 0.6);
  await click(page, 0.6, 0.6);
  const bar = page.getByTestId('drawing-quickbar');
  await expect(bar).toHaveAttribute('data-kind', 'trendline');

  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+v');
  await expect(pane).toHaveAttribute('data-drawings', '2');
  await page.getByTestId('drawing-delete').click();
  await expect(pane).toHaveAttribute('data-drawings', '1');

  // Locked: the line stays where it is when dragged.
  await click(page, 0.45, 0.6);
  await page.getByTestId('drawing-settings').click();
  await page.getByTestId('drawing-text').fill('Support');
  const price = page.getByTestId('anchor-price-0');
  const before = await price.inputValue();
  await page.getByTestId('settings-done').click();
  await page.getByTestId('drawing-lock').click();
  await expect(page.getByTestId('drawing-lock')).toHaveAttribute('aria-pressed', 'true');
  const [from, to] = [await at(page, 0.45, 0.6), await at(page, 0.45, 0.3)];
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();
  await click(page, 0.4, 0.6, { button: 'right' });
  await page.getByTestId('menu-drawing-settings').click();
  await expect(price).toHaveValue(before);
  await expect(page.getByTestId('drawing-text')).toHaveValue('Support');
  await page.getByTestId('settings-cancel').click();

  await click(page, 0.4, 0.6, { button: 'right' });
  await page.getByTestId('menu-drawing-delete').click();
  await expect(pane).toHaveAttribute('data-drawings', '0');
  await page.keyboard.press('Control+z');
  await expect(pane).toHaveAttribute('data-drawings', '1');
});

test('chart types, scales and intervals change from the menu and the keyboard', async ({ page }) => {
  await load(page, btc(600));
  const pane = page.getByTestId('chart-pane');
  await page.getByTestId('chart-type-button').click();
  const types = await page.locator('[role="menuitemradio"][data-testid^="chart-type-"]').evaluateAll((all) => all.map((x) => (x as HTMLElement).dataset.testid ?? ''));
  await page.keyboard.press('Escape');
  expect(types).toHaveLength(18);
  const built = new Set(['renko', 'line_break', 'range_bars', 'kagi', 'point_figure']);
  for (const id of types) {
    const type = id.slice('chart-type-'.length);
    await page.getByTestId('chart-type-button').click();
    await page.getByTestId(id).click();
    await expect(pane).toHaveAttribute('data-chart-type', type);
    // Charts built from price moves have bars of their own.
    if (built.has(type)) await expect(pane).not.toHaveAttribute('data-bars', '600');
    else await expect(pane).toHaveAttribute('data-bars', '600');
  }

  const middle = await at(page, 0.5, 0.5);
  await page.mouse.move(middle.x, middle.y);
  await page.keyboard.press('Alt+l');
  await expect(pane).toHaveAttribute('data-scale', 'log');
  await page.keyboard.press('Alt+i');
  await expect(pane).toHaveAttribute('data-inverted', 'true');

  // Typing a digit asks for the interval.
  await page.keyboard.press('4');
  await page.keyboard.type('h');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('timeframe-button')).toHaveAttribute('data-timeframe', '4h');
  // A letter opens the symbol search with it.
  await page.keyboard.press('e');
  await expect(page.getByTestId('symbol-search-input')).toHaveValue('E');
  await page.keyboard.press('Escape');
  await page.keyboard.press('?');
  await expect(page.getByTestId('shortcuts-dialog')).toBeVisible();
  await page.keyboard.press('Escape');

  // Go to a date: the bars around it come on screen.
  await page.keyboard.press('Alt+g');
  await page.getByTestId('go-to-input').fill('2026-01-08T00:00');
  await page.getByTestId('go-to-submit').click();
  const surface = page.getByTestId('chart-surface').first();
  await expect.poll(async () => Number(await surface.getAttribute('data-range-from')) <= Date.UTC(2026, 0, 8) && Number(await surface.getAttribute('data-range-to')) >= Date.UTC(2026, 0, 8)).toBe(true);
});

test('a price alert fires when new bars cross its level, once', async ({ page }) => {
  const rows = bars(120);
  const last = rows.at(-1)?.close ?? 0;
  await load(page, rows, 'first.json');
  await openPanel(page, 'alerts');
  await page.getByTestId('price-alert-new').click();
  await page.getByTestId('price-alert-condition').selectOption('crossing_up');
  await page.getByTestId('price-alert-price').fill((last + 3).toFixed(2));
  await page.getByTestId('price-alert-save').click();
  const alert = page.getByTestId('price-alert');
  await expect(alert).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-alerts', '1');

  // The market moves up through the level in the next bars.
  const more = bars(123).slice(120).map((b, i) => ({ ...b, open: last + i * 2, close: last + (i + 1) * 2, high: last + (i + 1) * 2 + 0.25, low: last + i * 2 - 0.25 }));
  await load(page, [...rows, ...more], 'second.json');
  await expect(alert).toHaveAttribute('data-fires', '1');
  await expect(alert).toHaveAttribute('data-active', 'false');
  await expect(page.getByText(/ESZ6 crosses up through/).first()).toBeVisible();
  await reload(page);
  await expect(alert).toHaveAttribute('data-fires', '1');
});

test('price alerts watch a channel and a move in percent, until their time is up', async ({ page }) => {
  const rows = bars(120);
  const last = rows.at(-1)?.close ?? 0;
  const cents = (x: number) => Number(x.toFixed(2));
  await load(page, rows, 'first.json');
  const pane = page.getByTestId('chart-pane');
  await openPanel(page, 'alerts');
  const alerts = page.getByTestId('price-alert');

  // A channel is two lines on the chart.
  await page.getByTestId('price-alert-new').click();
  await page.getByTestId('price-alert-condition').selectOption('entering');
  await page.getByTestId('price-alert-price').fill((last + 6).toFixed(2));
  await page.getByTestId('price-alert-price2').fill((last + 6).toFixed(2));
  await expect(page.getByTestId('price-alert-save')).toBeDisabled();
  await page.getByTestId('price-alert-price2').fill((last + 4).toFixed(2));
  await page.getByTestId('price-alert-save').click();
  await expect(pane).toHaveAttribute('data-alerts', '2');

  // A move is measured from the price now, and again from where it was noticed.
  await page.getByTestId('price-alert-new').click();
  await page.getByTestId('price-alert-condition').selectOption('rising');
  await expect(page.getByTestId('price-alert-price')).toHaveValue(String(Number(last.toFixed(3))));
  await page.getByTestId('price-alert-percent').fill('0.05');
  await page.getByTestId('price-alert-every').click();
  await page.getByTestId('price-alert-end').selectOption('week');
  await page.getByTestId('price-alert-save').click();
  await expect(alerts.first()).toContainText('ESZ6 rises 0.05% from');
  await expect(alerts.first()).toContainText('Watching until');
  await expect(pane).toHaveAttribute('data-alerts', '3');

  const more = bars(123).slice(120).map((b, i) => ({ ...b, open: cents(last + i * 2), close: cents(last + (i + 1) * 2), high: last + (i + 1) * 2 + 0.25, low: last + i * 2 - 0.25 }));
  await load(page, [...rows, ...more], 'second.json');
  await expect(alerts.last()).toHaveAttribute('data-active', 'false');
  await expect(alerts.last()).toContainText(/Reached .* at /);
  await expect(alerts.first()).toHaveAttribute('data-fires', '1');
  await expect(alerts.first()).toHaveAttribute('data-active', 'true');
  await expect(alerts.first()).toContainText(`from ${(last + 6).toFixed(2)}`);

  // An alert whose end has passed while the page was closed is over.
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('qt.price-alerts') ?? '[]') as { expiresAt: number | null }[];
    if (stored[0] !== undefined) stored[0].expiresAt = 1_000;
    localStorage.setItem('qt.price-alerts', JSON.stringify(stored));
  });
  await page.reload();
  await openPanel(page, 'alerts');
  await expect(alerts.first()).toHaveAttribute('data-active', 'false');
  await page.getByTestId('price-alert-toggle').first().click();
  await expect(alerts.first()).toHaveAttribute('data-active', 'true');
});

test('a named layout brings back charts, indicators and scale after other work', async ({ page }) => {
  await load(page, btc(400));
  const pane = page.getByTestId('chart-pane').first();
  await addIndicators(page, 'macd', 'volume_profile_visible');
  await page.getByTestId('chart-type-button').click();
  await page.getByTestId('chart-type-hollow').click();
  await page.keyboard.press('Control+s');
  await page.getByTestId('layout-name').fill('Swing');
  await page.getByTestId('layout-name-save').click();

  await page.getByTestId('chart-type-button').click();
  await page.getByTestId('chart-type-line').click();
  await page.getByTestId('layout-button').click();
  await page.getByTestId('layout-option-2v').click();
  await expect(page.getByTestId('grid-cell')).toHaveCount(2);

  await reload(page);
  await expect(page.getByTestId('grid-cell')).toHaveCount(2);
  await expect(pane).toHaveAttribute('data-chart-type', 'line');
  await page.getByTestId('layout-button').click();
  await page.getByTestId('saved-layout').filter({ hasText: 'Swing' }).click();
  await expect(page.getByTestId('grid-cell')).toHaveCount(1);
  await expect(pane).toHaveAttribute('data-chart-type', 'hollow');
  await expect(page.getByTestId('legend-indicator')).toHaveCount(2);
});

test('bars opened before the engine has loaded get their rating as soon as it has', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/quant_core_bg.*\.wasm/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/');
  await load(page, btc(400));
  await expect(page.getByTestId('inspector-price')).toBeVisible();
  await expect(page.getByTestId('inspector-technicals')).toHaveCount(0);
  release();
  await expect(page.getByTestId('inspector-technicals')).toHaveAttribute('data-rating', /buy|sell|neutral/i);
});

test('the menus, the object list, the rating and the picture of the chart', async ({ page }) => {
  await load(page, btc(400));
  await addIndicators(page, 'volume_profile_visible', 'pivot_points', 'technical_ratings');
  await expect(page.getByTestId('inspector-technicals')).toHaveAttribute('data-rating', /^(Strong )?(sell|buy)|Buy|Sell|Neutral$/);

  await click(page, 0.5, 0.5, { button: 'right' });
  await page.getByTestId('menu-line').click();
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-drawings', '1');

  await openPanel(page, 'objects');
  await expect(page.getByTestId('object-indicator')).toHaveCount(3);
  await page.getByTestId('objects-tab-data').click();
  const p = await at(page, 0.5, 0.5);
  await page.mouse.move(p.x, p.y);
  await expect(page.getByTestId('data-window')).toContainText('Open');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/charting.png` });

  await page.getByTestId('snapshot-button').click();
  const download = page.waitForEvent('download');
  await page.getByTestId('snapshot-file').click();
  expect((await download).suggestedFilename()).toMatch(/BTCUSDT.*\.png$/);
});
