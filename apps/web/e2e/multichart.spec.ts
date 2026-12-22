import { expect, test, type Page } from '@playwright/test';

import { SCREENSHOT_DIR, market } from './fixtures.ts';
import { pickLayout, pickSymbol, pickTimeframe, pickTool, setIndicators, setSync } from './shell.ts';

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
    await pickLayout(page, id);
    await expect(page.getByTestId('grid-cell')).toHaveCount(count);
    await expect(page.getByTestId('chart-pane')).toHaveCount(count);
    await expect(page.getByTestId('chart-grid')).toHaveAttribute('data-pane-count', String(count));
  }
  await pickLayout(page, '16');
  await expect(page.getByTestId('chart-pane').nth(15).locator('canvas').first()).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/multichart-16.png` });
});

test('syncs symbol, timeframe, crosshair, date range and drawings across panes', async ({ page }) => {
  // Four charts redrawn on every step: about 20 s alone and close to 30 s beside another spec on a slow machine.
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await loadMarket(page);
  await pickLayout(page, '4');
  const panes = page.getByTestId('chart-pane');
  await expect(panes).toHaveCount(4);

  // Each pane its own symbol.
  const symbols = ['BTCUSDT@binance', 'ETHUSDT@binance', 'SOLUSDT@binance', 'ESZ6@cme'];
  for (const [i, symbol] of symbols.entries()) {
    await page.getByTestId('grid-cell').nth(i).click({ position: { x: 20, y: 20 } });
    await expect(page.getByTestId('grid-cell').nth(i)).toHaveAttribute('data-active', 'true');
    await pickSymbol(page, symbol);
    await expect(panes.nth(i)).toHaveAttribute('data-series', `${symbol} 1m`);
  }

  // Timeframe sync: one change re-aggregates every pane.
  await setSync(page, 'timeframe', true);
  await pickTimeframe(page, '5m');
  for (const [i, symbol] of symbols.entries()) {
    await expect(panes.nth(i)).toHaveAttribute('data-series', `${symbol} 5m`);
    await expect(panes.nth(i)).toHaveAttribute('data-bars', '120');
  }

  // Crosshair sync: hovering one pane moves the crosshair of the others to the same bar.
  await page.mouse.move(700, 2);
  const newest = await page.getByTestId('legend-close').allTextContents();
  const hover = await at(page, 0, 0.5, 0.4);
  await page.mouse.move(hover.x, hover.y);
  await expect(page.getByTestId('chart-surface').nth(1)).toHaveAttribute('data-crosshair', /^\d+$/);
  const crossTime = await page.getByTestId('chart-surface').nth(1).getAttribute('data-crosshair');
  await expect(page.getByTestId('chart-surface').nth(3)).toHaveAttribute('data-crosshair', crossTime ?? '');
  // The legends follow it too, also straight from one pane to the next, and go back to the newest bar with it.
  const closes = () => page.getByTestId('legend-close').allTextContents();
  const next = await at(page, 1, 0.3, 0.4);
  await page.mouse.move(next.x, next.y);
  await expect(page.getByTestId('chart-surface').nth(3)).not.toHaveAttribute('data-crosshair', crossTime ?? '');
  const hovered = await closes();
  expect(hovered.every((close, i) => close !== '' && close !== newest[i])).toBe(true);
  await page.mouse.move(next.x, 2);
  await expect(page.locator('[data-crosshair]')).toHaveCount(0);
  await expect.poll(closes).toEqual(newest);

  // Date range sync: zooming one pane zooms the others to the same dates.
  await setSync(page, 'dateRange', true);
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
  await setSync(page, 'symbol', true);
  for (let i = 0; i < 4; i += 1) await expect(panes.nth(i)).toHaveAttribute('data-series', 'BTCUSDT@binance 5m');
  await setSync(page, 'symbol', false);
  await page.getByTestId('grid-cell').nth(1).click({ position: { x: 20, y: 20 } });
  await pickSymbol(page, 'ETHUSDT@binance');
  await page.getByTestId('grid-cell').nth(0).click({ position: { x: 20, y: 20 } });

  // Drawings on pane 0, shared with the panes on the same symbol.
  await pickTool(page, 'trendline');
  await drag(page, 0, [0.2, 0.7], [0.6, 0.3]);
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '1');
  await pickTool(page, 'fib');
  await drag(page, 0, [0.55, 0.25], [0.8, 0.65]);
  await pickTool(page, 'hline');
  await page.mouse.click((await at(page, 0, 0.3, 0.5)).x, (await at(page, 0, 0.3, 0.5)).y);
  await pickTool(page, 'price_range');
  await drag(page, 0, [0.1, 0.6], [0.25, 0.35]);
  await pickTool(page, 'note');
  const notePoint = await at(page, 0, 0.35, 0.15);
  await page.mouse.click(notePoint.x, notePoint.y);
  await expect(page.getByTestId('note-editor')).toBeVisible();
  await page.getByTestId('note-editor').fill('Breakout retest');
  await page.getByTestId('note-editor').press('Enter');
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '5');
  await expect(panes.nth(2)).toHaveAttribute('data-drawings', '5');
  await expect(panes.nth(3)).toHaveAttribute('data-drawings', '5');
  await expect(panes.nth(1)).toHaveAttribute('data-drawings', '0');
  await setSync(page, 'drawings', false);
  await expect(panes.nth(2)).toHaveAttribute('data-drawings', '0');
  await setSync(page, 'drawings', true);

  // Select the trend line by clicking it, drag it, and delete it with the keyboard.
  const onLine = await at(page, 0, 0.3, 0.6);
  await page.mouse.click(onLine.x, onLine.y);
  await drag(page, 0, [0.3, 0.6], [0.32, 0.55]);
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '5');
  await page.keyboard.press('Delete');
  await expect(panes.nth(0)).toHaveAttribute('data-drawings', '4');
  await pickTool(page, 'trendline');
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
    await setIndicators(page, ['ema', 'macd', 'vwap'][i - 1] ?? 'ema');
  }
  await page.getByTestId('grid-cell').nth(3).click({ position: { x: 20, y: 20 } });
  await pickSymbol(page, 'ESZ6@cme');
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
  await pickLayout(page, '2v');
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
