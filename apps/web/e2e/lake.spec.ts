import { readFile } from 'node:fs/promises';

import { expect, test, type Page } from '@playwright/test';

import { bars, walk } from './fixtures.ts';
import { closeDataMenu, openDataMenu, openPanel, pickLayout, pickSymbol, pickTimeframe } from './shell.ts';

const SERIES = bars(120);

async function openJson(page: Page, rows: unknown[], name = 'esz6.json') {
  await page.getByTestId('file-input').setInputFiles({
    name,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(rows)),
  });
}

/** Opening the lake compiles the 33 MB DuckDB module, which is slow on a busy CI machine. */
const LAKE_OPEN_TIMEOUT = 30_000;

async function lakeReady(page: Page) {
  await expect(page.getByTestId('lake-status')).toHaveText(/^Lake: \d+ bars saved in this browser$/, { timeout: LAKE_OPEN_TIMEOUT });
}

/** Exports the active series and returns the downloaded file. */
async function exportAs(page: Page, format: 'csv' | 'parquet' | 'arrow') {
  await openDataMenu(page);
  await page.getByTestId('export-format').selectOption(format);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-button').click()]);
  await closeDataMenu(page);
  const path = await download.path();
  return { name: download.suggestedFilename(), bytes: await readFile(path) };
}

test('keeps loaded bars in the browser across reloads', async ({ page }) => {
  await page.goto('/');
  await lakeReady(page);
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 0 bars saved in this browser');

  await openJson(page, SERIES);
  await expect(page.getByTestId('lake-activity')).toHaveText('Saved 120 bars from esz6.json');
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');

  await page.reload();
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser', { timeout: LAKE_OPEN_TIMEOUT });
  await expect(page.getByTestId('status')).toHaveText('120 bars · ESZ6@cme 1m');
  await expect(page.getByTestId('chart-pane').locator('canvas').first()).toBeVisible();

  // Loading the same bars again replaces them instead of duplicating them.
  await openJson(page, SERIES);
  await expect(page.getByTestId('lake-activity')).toHaveText('Saved 120 bars from esz6.json');
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');
});

test('reads only the saved bars that a chart or panel shows', async ({ page }) => {
  // Without the venues' lists the heatmap shows what the lake holds and nothing else.
  for (const host of ['https://data-api.binance.vision/**', 'https://api.hyperliquid.xyz/**']) await page.route(host, (route) => route.abort('internetdisconnected'));
  await page.goto('/');
  await lakeReady(page);
  const named = (symbol: string, count: number, scale: number) =>
    bars(count).map((b) => ({ ...b, symbol, open: b.open * scale, high: b.high * scale, low: b.low * scale, close: b.close * scale }));
  const nq = named('NQZ6', 300, 2);
  const ym = named('YMZ6', 500, 3);
  await openJson(page, [...SERIES, ...nq, ...ym]);
  const status = page.getByTestId('lake-status');
  await expect(status).toHaveText('Lake: 920 bars saved in this browser');

  // After a reload every series is listed and quoted, but only the chart's 120 bars are read.
  await page.reload();
  await expect(status).toHaveText('Lake: 920 bars saved in this browser', { timeout: LAKE_OPEN_TIMEOUT });
  await expect(page.getByTestId('status')).toHaveText('120 bars · ESZ6@cme 1m');
  await expect(status).toHaveAttribute('data-loaded-bars', '120');
  const row = (instrument: string) => page.locator(`[data-testid="watchlist-row"][data-instrument="${instrument}"]`);
  const priced = (price: number) => price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  await expect(row('NQZ6@cme')).toContainText(priced(nq.at(-1)!.close));
  await expect(row('YMZ6@cme')).toContainText(priced(ym.at(-1)!.close));
  await page.getByTestId('panel-heatmap').click();
  await page.getByTestId('heatmap-kind').click();
  await page.getByTestId('heatmap-kind-mine').click();
  await expect(page.getByTestId('heatmap-page')).toHaveAttribute('data-tiles', '3');
  await expect(status).toHaveAttribute('data-loaded-bars', '120');

  // Another symbol reads its bars; the first stays in memory for the way back.
  await pickSymbol(page, 'NQZ6@cme');
  await expect(page.getByTestId('status')).toHaveText('300 bars · NQZ6@cme 1m');
  await expect(status).toHaveAttribute('data-loaded-bars', '420');

  // Bars imported into a series on screen show at once.
  const more = named('NQZ6', 310, 2).slice(300);
  const columns = ['symbol', 'venue', 'asset_class', 'timeframe', 'ts_open', 'open', 'high', 'low', 'close', 'volume', 'quote_volume', 'trades_count'] as const;
  const csv = [columns.join(','), ...more.map((b) => columns.map((c) => (c === 'ts_open' ? new Date(b.ts_open).toISOString() : b[c])).join(','))].join('\n');
  await page.getByTestId('import-input').setInputFiles({ name: 'more.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(status).toHaveText('Lake: 930 bars saved in this browser');
  await expect(page.getByTestId('status')).toHaveText('310 bars · NQZ6@cme 1m · more.csv');

  // A second pane reads its own series.
  await pickLayout(page, '2v');
  await page.getByTestId('chart-pane').nth(1).click();
  await pickSymbol(page, 'YMZ6@cme');
  await expect(page.getByTestId('status')).toHaveText(/^500 bars · YMZ6@cme 1m/);
  await expect(page.getByTestId('chart-pane')).toHaveCount(2);
  await expect(page.getByTestId('lake-error')).toHaveCount(0);
});

test('panels and the phone read the saved bars they need', async ({ page }) => {
  test.setTimeout(60_000);
  const daily = (symbol: string, venue: string, seed: number) => walk({ symbol, venue, timeframe: '1d', stepMs: 86_400_000, count: 200, price: 100, seed, start: Date.UTC(2025, 0, 1) });
  await page.goto('/');
  await lakeReady(page);
  await openJson(page, [...SERIES, ...daily('ESZ6', 'cme', 1), ...daily('AAPL', 'nasdaq', 2), ...daily('MSFT', 'nasdaq', 3), ...daily('NVDA', 'nasdaq', 4)]);
  const status = page.getByTestId('lake-status');
  await expect(status).toHaveText('Lake: 920 bars saved in this browser');
  await openPanel(page, 'seasonals');
  await page.reload();
  await expect(status).toHaveText('Lake: 920 bars saved in this browser', { timeout: LAKE_OPEN_TIMEOUT });

  // Seasonals read the daily series beside the minutes on the chart.
  await pickSymbol(page, 'ESZ6@cme');
  await pickTimeframe(page, '1m');
  await expect(page.getByTestId('status')).toHaveText('120 bars · ESZ6@cme 1m');
  await expect(page.getByTestId('seasonals-matrix')).toBeVisible();
  const counts = await page.getByTestId('seasonals-weekday').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-count'))));
  expect(counts.reduce((a, b) => a + b, 0)).toBe(199);

  // The risk report reads every holding's daily bars, then computes.
  await openPanel(page, 'risk');
  await page.getByTestId('risk-equal-weight').click();
  await expect(page.getByTestId('risk-holding')).toHaveCount(4);
  await expect(page.getByTestId('risk-position')).toHaveCount(4);
  await expect(page.getByTestId('risk-error')).toHaveCount(0);
  await expect(status).toHaveAttribute('data-loaded-bars', '920');

  // On a phone the market on screen is read, and another one when it is picked.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const symbol = page.getByTestId('phone-symbol');
  const chart = page.getByTestId('chart-pane').first();
  await expect(symbol).toHaveAttribute('data-instrument', 'ESZ6@cme', { timeout: LAKE_OPEN_TIMEOUT });
  await expect(chart).toHaveAttribute('data-bars', '120');
  await page.getByTestId('phone-close').click();
  await page.getByTestId('watchlist-row').filter({ hasText: 'NVDA' }).click();
  await expect(symbol).toHaveAttribute('data-instrument', 'NVDA@nasdaq');
  // It has daily bars only, so the chart leaves the minutes.
  await expect(page.getByTestId('phone-interval')).toHaveAttribute('data-timeframe', '1d');
  await expect(chart).toHaveAttribute('data-bars', '200');
});

test('works offline: DuckDB and its extensions come from this app', async ({ context, page }) => {
  const app = new URL(test.info().project.use.baseURL!).origin;
  const requested: string[] = [];
  await context.route('**/*', (route) => {
    const url = route.request().url();
    requested.push(url);
    return url.startsWith(app) ? route.continue() : route.abort('internetdisconnected');
  });
  await page.goto('/');
  await lakeReady(page);
  await openJson(page, SERIES);
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');
  const parquet = await exportAs(page, 'parquet');
  expect(parquet.bytes.subarray(0, 4).toString('latin1')).toBe('PAR1');
  expect(requested.filter((url) => !url.startsWith(app))).toEqual([]);
  for (const name of ['json', 'parquet']) {
    expect(requested.some((url) => new RegExp(`/duckdb-extensions/v[\\d.]+/wasm_eh/${name}\\.duckdb_extension\\.wasm$`).test(url))).toBe(true);
  }
});

test('exports the active series as CSV, Parquet and Arrow downloads', async ({ page }) => {
  await page.goto('/');
  await lakeReady(page);
  await openJson(page, SERIES);
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');

  const csv = await exportAs(page, 'csv');
  expect(csv.name).toBe('ESZ6_cme_1m.csv');
  await expect(page.getByTestId('lake-activity')).toHaveText('Exported 120 bars to ESZ6_cme_1m.csv');
  const lines = csv.bytes.toString('utf8').trimEnd().split('\n');
  expect(lines[0]).toBe(
    'symbol,venue,asset_class,timeframe,ts_open,open,high,low,close,volume,quote_volume,trades_count,funding_rate,open_interest',
  );
  expect(lines).toHaveLength(SERIES.length + 1);
  lines.slice(1).forEach((line, i) => {
    const bar = SERIES[i]!;
    const cells = line.split(',');
    expect(cells.slice(0, 5)).toEqual(['ESZ6', 'cme', 'FUTURES', '1m', new Date(bar.ts_open).toISOString()]);
    const numbers = [bar.open, bar.high, bar.low, bar.close, bar.volume, bar.quote_volume, bar.trades_count];
    expect(cells.slice(5, 12).map(Number)).toEqual(numbers);
    expect(cells.slice(12)).toEqual(['', '']);
  });

  const parquet = await exportAs(page, 'parquet');
  expect(parquet.name).toBe('ESZ6_cme_1m.parquet');
  expect(parquet.bytes.subarray(0, 4).toString('latin1')).toBe('PAR1');
  expect(parquet.bytes.subarray(-4).toString('latin1')).toBe('PAR1');
  expect(parquet.bytes.includes('quantterminal.primitive')).toBe(true);

  const arrow = await exportAs(page, 'arrow');
  expect(arrow.name).toBe('ESZ6_cme_1m.arrow');
  expect(arrow.bytes.subarray(0, 6).toString('latin1')).toBe('ARROW1');
  expect(arrow.bytes.subarray(-6).toString('latin1')).toBe('ARROW1');
  await expect(page.getByTestId('lake-error')).toHaveCount(0);
});

test('exports only the selected series', async ({ page }) => {
  await page.goto('/');
  await lakeReady(page);
  const other = bars(30).map((bar) => ({ ...bar, symbol: 'NQZ6' }));
  await openJson(page, [...SERIES, ...other]);
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 150 bars saved in this browser');
  await pickSymbol(page, 'NQZ6@cme');
  const csv = await exportAs(page, 'csv');
  expect(csv.name).toBe('NQZ6_cme_1m.csv');
  const rows = csv.bytes.toString('utf8').trimEnd().split('\n').slice(1);
  expect(rows).toHaveLength(30);
  expect(rows.every((row) => row.startsWith('NQZ6,cme,'))).toBe(true);
});

test('imports CSV, Parquet and Arrow exports back without losing anything', async ({ browser }) => {
  // Four fresh browsers, each opening a lake of its own: close to the default 30 s on a busy machine.
  test.setTimeout(60_000);
  const source = await browser.newPage();
  await source.goto('/');
  await lakeReady(source);
  await openJson(source, SERIES);
  await expect(source.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');
  const exports = {
    csv: await exportAs(source, 'csv'),
    parquet: await exportAs(source, 'parquet'),
    arrow: await exportAs(source, 'arrow'),
  };
  await source.context().close();

  for (const file of Object.values(exports)) {
    // A fresh context has its own, empty browser storage.
    const page = await browser.newPage();
    await page.goto('/');
    await lakeReady(page);
    await page.getByTestId('import-input').setInputFiles({ name: file.name, mimeType: 'application/octet-stream', buffer: file.bytes });
    await expect(page.getByTestId('lake-activity')).toHaveText(`Imported 120 bars from ${file.name}`);
    await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');
    await expect(page.getByTestId('status')).toHaveText(`120 bars · ESZ6@cme 1m · ${file.name}`);
    const roundTrip = await exportAs(page, 'csv');
    expect(roundTrip.bytes.equals(exports.csv.bytes), `${file.name} round trip`).toBe(true);
    await page.context().close();
  }
});

test('saves bars opened before the lake is ready', async ({ page }) => {
  await page.goto('/');
  await openJson(page, SERIES);
  await expect(page.getByTestId('status')).toHaveText('120 bars · ESZ6@cme 1m · esz6.json');
  await expect(page.getByTestId('lake-activity')).toHaveText('Saved 120 bars from esz6.json', { timeout: LAKE_OPEN_TIMEOUT });
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');
});

test('reports a bad import file and keeps the lake unchanged', async ({ page }) => {
  await page.goto('/');
  await lakeReady(page);
  await openJson(page, SERIES);
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');

  const header = 'symbol,venue,asset_class,timeframe,ts_open,open,high,low,close,volume,quote_volume,trades_count';
  const good = 'ESZ6,cme,FUTURES,1m,2026-02-01T00:00:00.000Z,10,11,9,10.5,5,52.5,3';
  const notANumber = 'ESZ6,cme,FUTURES,1m,2026-02-01T00:01:00.000Z,ten,11,9,10.5,5,52.5,3';
  await page.getByTestId('import-input').setInputFiles({
    name: 'bad.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from([header, good, notANumber].join('\n')),
  });
  await expect(page.getByTestId('lake-error')).toHaveText(/^bad\.csv: row 1, column open: expected .+, got "ten"$/);

  const highBelowBody = 'ESZ6,cme,FUTURES,1m,2026-02-01T00:01:00.000Z,10,9,8,10.5,5,52.5,3';
  await page.getByTestId('import-input').setInputFiles({
    name: 'invalid.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from([header, good, highBelowBody].join('\n')),
  });
  await expect(page.getByTestId('lake-error')).toHaveText(/row 1 failed validation: .*HIGH_BELOW_BODY at high/);
  await expect(page.getByTestId('lake-status')).toHaveText('Lake: 120 bars saved in this browser');
  await expect(page.getByTestId('status')).toHaveText('120 bars · ESZ6@cme 1m · esz6.json');
});

test('falls back to an in-memory lake when another tab holds the browser lake', async ({ context }) => {
  const first = await context.newPage();
  await first.goto('/');
  await lakeReady(first);
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByTestId('lake-status')).toHaveText('Lake: 0 bars in memory only, not saved', { timeout: LAKE_OPEN_TIMEOUT });
  await expect(second.getByTestId('lake-status')).toHaveAttribute('title', /Access Handle/);
  await openJson(second, SERIES);
  await expect(second.getByTestId('lake-activity')).toHaveText('Saved 120 bars from esz6.json');
  await expect(second.getByTestId('lake-status')).toHaveText('Lake: 120 bars in memory only, not saved');
  const csv = await exportAs(second, 'csv');
  expect(csv.bytes.toString('utf8').trimEnd().split('\n')).toHaveLength(SERIES.length + 1);
});
