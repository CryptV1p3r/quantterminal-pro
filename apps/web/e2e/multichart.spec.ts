import { expect, test, type Page } from '@playwright/test';

import { SCREENSHOT_DIR, market } from './fixtures.ts';

async function loadMarket(page: Page) {
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({
    name: 'market.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(market())),
  });
  await expect(page.getByTestId('status')).toHaveText('600 bars · BTCUSDT@binance 1m · market.json');
}

/** A point inside a pane's price area, as fractions of its width and height. */
async function at(page: Page, pane: number, fx: number, fy: number) {
  const box = await page.getByTestId('chart-surface').nth(pane).boundingBox();
  if (box === null) throw new Error(`pane ${pane} is not visible`);
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

async function drag(page: Page, pane: number, from: [number, number], to: [number, number]) {
  const a = await at(page, pane, ...from);
  const b = await at(page, pane, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
}

test('lays out 1 to 16 synchronized chart panes', async ({ page }) => {
  await loadMarket(page);
  for (const [id, count] of [
    ['2v', 2],
    ['3l', 3],
    ['4', 4],
    ['6', 6],
    ['8', 8],
    ['9', 9],
    ['12', 12],
    ['16', 16],
    ['1', 1],
  ] as const) {
    await page.getByTestId('layout-select').selectOption(id);
    await expect(page.getByTestId('grid-cell')).toHaveCount(count);
    await expect(page.getByTestId('chart-pane')).toHaveCount(count);
    await expect(page.getByTestId('chart-grid')).toHaveAttribute('data-pane-count', String(count));
  }
  await page.getByTestId('layout-select').selectOption('16');
  await expect(page.getByTestId('chart-pane').nth(15).locator('canvas').first()).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/multichart-16.png` });
});

test('syncs symbol, timeframe, crosshair, date range and drawings across panes', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await loadMarket(page);
  await page.getByTestId('layout-select').selectOption('4');
  const panes = page.getByTestId('chart-pane');
  await expect(panes).toHaveCount(4);

  // Each pane its own symbol.
  const symbols = ['BTCUSDT@binance', 'ETHUSDT@binance', 'SOLUSDT@binance', 'ESZ6@cme'];
  for (const [i, symbol] of symbols.entries()) {
    await page.getByTestId('grid-cell').nth(i).click({ position: { x: 20, y: 20 } });
    await expect(page.getByTestId('grid-cell').nth(i)).toHaveAttribute('data-active', 'true');
    await page.getByTestId('symbol-select').selectOption(symbol);
    await expect(panes.nth(i)).toHaveAttribute('data-series', `${symbol} 1m`);
  }

  // Timeframe sync: one change re-aggregates every pane.
  await page.getByTestId('sync-timeframe').click();
  await expect(page.getByTestId('sync-timeframe')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('timeframe-select').selectOption('5m');
  for (const [i, symbol] of symbols.entries()) {
    await expect(panes.nth(i)).toHaveAttribute('data-series', `${symbol} 5m`);
    await expect(panes.nth(i)).toHaveAttribute('data-bars', '120');
  }

  // Crosshair sync: hovering one pane moves the crosshair of the others to the same bar.
  const hover = await at(page, 0, 0.5, 0.4);
  await page.mouse.move(hover.x, hover.y);
  await expect(page.getByTestId('chart-surface').nth(1)).toHaveAttribute('data-crosshair', /^\d+$/);
  const crossTime = await page.getByTestId('chart-surface').nth(1).getAttribute('data-crosshair');
  await expect(page.getByTestId('chart-surface').nth(3)).toHaveAttribute('data-crosshair', crossTime ?? '');

  // Date range sync: zooming one pane zooms the others to the same dates.
  await page.getByTestId('sync-dateRange').click();
  await page.mouse.move(hover.x, hover.y);
  await page.mouse.wheel(0, -400);
  const surface0 = page.getByTestId('chart-surface').nth(0);
  const surface2 = page.getByTestId('chart-surface').nth(2);
  await expect
    .poll(async () => {
      const a = Number(await surface0.getAttribute('data-range-from'));
      const b = Number(await surface2.getAttribute('data-range-from'));
      return Math.abs(a - b) <= 5 * 60_000 && a > Date.UTC(2026, 0, 5);
    })
    .toBe(true);

  // Symbol sync: the active pane's symbol goes to every pane.
  await page.getByTestId('grid-cell').nth(0).click({ position: { x: 20, y: 20 } });
  await page.getByTestId('sync-symbol').click();
  for (let i = 0; i < 4; i += 1) await expect(panes.nth(i)).toHaveAttribute('data-series', 'BTCUSDT@binance 5m');
  await page.getByTestId('sync-symbol').click();
  await page.getByTestId('grid-cell').nth(1).click({ position: { x: 20, y: 20 } });
  await page.getByTestId('symbol-select').selectOption('ETHUSDT@binance');
  await page.getByTestId('grid-cell').nth(0).click({ position: { x: 20, y: 20 } });

  // Drawings on pane 0, shared with the panes on the same symbol.
  await page.getByTestId('tool-trendline').click();
  await drag(page, 0, [0.2, 0.7], [0.6, 0.3]);
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '1');
  await page.getByTestId('tool-fib').click();
  await drag(page, 0, [0.55, 0.25], [0.8, 0.65]);
  await page.getByTestId('tool-hline').click();
  await page.mouse.click((await at(page, 0, 0.3, 0.5)).x, (await at(page, 0, 0.3, 0.5)).y);
  await page.getByTestId('tool-price_range').click();
  await drag(page, 0, [0.1, 0.6], [0.25, 0.35]);
  await page.getByTestId('tool-note').click();
  const notePoint = await at(page, 0, 0.35, 0.15);
  await page.mouse.click(notePoint.x, notePoint.y);
  await expect(page.getByTestId('note-editor')).toBeVisible();
  await page.getByTestId('note-editor').fill('Breakout retest');
  await page.getByTestId('note-editor').press('Enter');
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '5');
  await expect(panes.nth(2)).toHaveAttribute('data-drawings', '5');
  await expect(panes.nth(3)).toHaveAttribute('data-drawings', '5');
  await expect(panes.nth(1)).toHaveAttribute('data-drawings', '0');
  await page.getByTestId('sync-drawings').click();
  await expect(panes.nth(2)).toHaveAttribute('data-drawings', '0');
  await page.getByTestId('sync-drawings').click();

  // Select the trend line by clicking it, drag it, and delete it with the keyboard.
  const onLine = await at(page, 0, 0.3, 0.6);
  await page.mouse.click(onLine.x, onLine.y);
  await drag(page, 0, [0.3, 0.6], [0.32, 0.55]);
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '5');
  await page.keyboard.press('Delete');
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '4');
  await page.getByTestId('tool-trendline').click();
  await drag(page, 0, [0.15, 0.75], [0.5, 0.45]);
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '5');

  // Indicators through the command palette.
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('command-palette')).toBeVisible();
  await page.getByTestId('palette-input').fill('bollinger');
  await page.getByTestId('palette-input').press('Enter');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await page.getByTestId('palette-input').fill('relative strength');
  await page.getByTestId('palette-input').press('Enter');
  await expect(page.getByTestId('indicator-status')).toHaveText(
    'Bollinger Bands: upper, middle, lower · Relative Strength Index: value',
  );
  await expect(panes.nth(0)).toHaveAttribute('data-panes', '2');
  for (const i of [1, 2, 3]) {
    await page.getByTestId('grid-cell').nth(i).click({ position: { x: 20, y: 20 } });
    await page.getByTestId('indicator-select').selectOption(['ema', 'macd', 'vwap'][i - 1] ?? 'ema');
  }
  await page.getByTestId('grid-cell').nth(3).click({ position: { x: 20, y: 20 } });
  await page.getByTestId('symbol-select').selectOption('ESZ6@cme');
  await page.mouse.move(hover.x, hover.y);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/multichart-grid.png` });

  // The palette switches layouts too.
  await page.keyboard.press('Control+k');
  await page.getByTestId('palette-input').fill('3 × 3');
  await page.getByTestId('palette-input').press('Enter');
  await expect(page.getByTestId('grid-cell')).toHaveCount(9);
});

test('resizes panes with the splitters', async ({ page }) => {
  await loadMarket(page);
  await page.getByTestId('layout-select').selectOption('2v');
  const grid = page.getByTestId('chart-grid');
  const before = await page.getByTestId('grid-cell').nth(0).boundingBox();
  const splitter = await page.getByTestId('splitter-col').first().boundingBox();
  if (before === null || splitter === null) throw new Error('grid not visible');
  await page.mouse.move(splitter.x + splitter.width / 2, splitter.y + splitter.height / 2);
  await page.mouse.down();
  await page.mouse.move(splitter.x + 200, splitter.y + splitter.height / 2, { steps: 5 });
  await page.mouse.up();
  const after = await page.getByTestId('grid-cell').nth(0).boundingBox();
  expect((after?.width ?? 0) - before.width).toBeGreaterThan(150);
  await expect(grid).toHaveAttribute('data-layout', '2v');
});
