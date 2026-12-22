import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';

import { SCREENSHOT_DIR } from './fixtures.ts';
import { resizePanel } from './shell.ts';

interface Tape {
  tick_size: number;
  trades: { ts_ms: number[]; price: number[]; size: number[]; side: number[] };
  book: { ts_ms: number[]; side: number[]; price: number[]; size: number[]; snapshot: number[] };
}

const TAPE = JSON.parse(readFileSync(new URL('../../../fixtures/orderflow/tape.json', import.meta.url), 'utf8')) as Tape;
const EXPECTED = JSON.parse(readFileSync(new URL('../../../fixtures/orderflow/expected.json', import.meta.url), 'utf8')) as {
  classify: { side: number[] };
};

const ns = (ms: number) => (BigInt(ms) * 1_000_000n).toString();

/** The reference tape as NormalizedTick rows and level-2 book updates. */
const ticks = TAPE.trades.ts_ms.map((t, i) => ({
  symbol: 'BTCUSDT',
  venue: 'binance',
  ts_ns: ns(t),
  price: TAPE.trades.price[i],
  size: TAPE.trades.size[i],
  aggressor_side: TAPE.trades.side[i] === 1 ? 'BUY' : 'SELL',
  trade_id: String(i).padStart(6, '0'),
}));
const book = TAPE.book.ts_ms.map((t, i) => ({
  symbol: 'BTCUSDT',
  venue: 'binance',
  ts_ns: ns(t),
  seq: i,
  side: TAPE.book.side[i] === 1 ? 'BID' : 'ASK',
  price: TAPE.book.price[i],
  size: TAPE.book.size[i],
  snapshot: TAPE.book.snapshot[i] === 1,
}));

test('footprint candles, imbalances, stacked zones, CVD and the DOM ladder from stored ticks and book', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1800, height: 1100 });
  await page.goto('/');
  await page.getByTestId('panel-orderflow').click();

  const tickInput = page.getByTestId('orderflow-ticks-input');
  await expect(tickInput).toBeEnabled({ timeout: 30_000 });
  await tickInput.setInputFiles({ name: 'ticks.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(ticks)) });
  await expect(page.getByTestId('orderflow-note')).toHaveText(`Imported ${ticks.length} ticks from ticks.json`);
  await expect(page.getByTestId('orderflow-book-input')).toBeEnabled();
  await page.getByTestId('orderflow-book-input').setInputFiles({ name: 'book.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(book)) });
  await expect(page.getByTestId('orderflow-note')).toHaveText(`Imported ${book.length} book updates from book.json`);

  // Defaults equal the first reference case: 1-minute bars, one tick per row, diagonal 3:1
  // imbalances, three stacked rows; icebergs and absorption with the core's DOM defaults.
  const summary = page.getByTestId('orderflow-summary');
  await expect(summary).toContainText(`${ticks.length} trades → 15 bars, 10 stacked zones, 5 icebergs, 48 absorptions`);
  const chart = page.getByTestId('footprint-chart');
  await expect(chart).toHaveAttribute('data-bars', '15');
  await expect(chart).toHaveAttribute('data-zones', '10');
  await expect(chart).toHaveAttribute('data-painted-bars', '15');
  expect(Number(await chart.getAttribute('data-imbalances'))).toBeGreaterThan(0);
  expect(Number(await chart.getAttribute('data-cells'))).toBeGreaterThan(15);

  // The second reference case: 15-second bars, two ticks per row, horizontal 2.5:1 imbalances.
  await page.getByTestId('orderflow-settings').click();
  await page.getByTestId('orderflow-timeframe').selectOption('15000');
  await page.getByTestId('orderflow-row-ticks').fill('2');
  await page.getByTestId('orderflow-imbalance').selectOption('horizontal');
  await page.getByTestId('orderflow-ratio').fill('2.5');
  await page.getByTestId('orderflow-stacked').fill('2');
  await page.getByTestId('orderflow-min-volume').fill('1');
  await expect(summary).toContainText('→ 60 bars, 28 stacked zones');

  // Lee-Ready against the replayed book agrees with the reference classification.
  const agree = EXPECTED.classify.side.filter((s, i) => s === TAPE.trades.side[i]).length / ticks.length;
  await page.getByTestId('orderflow-sides').selectOption('lee-ready');
  await expect(summary).toContainText(`Lee-Ready agrees with the feed on ${(agree * 100).toFixed(1)}%`);
  await page.getByTestId('orderflow-sides').selectOption('feed');

  // Coarser rows for reading: cell volumes print once the rows are tall enough and the
  // panel is widened (by its left edge) so each footprint bar is wide enough for text.
  await resizePanel(page, -700);
  await page.getByTestId('orderflow-timeframe').selectOption('60000');
  await page.getByTestId('orderflow-row-ticks').fill('5');
  await page.getByTestId('orderflow-imbalance').selectOption('diagonal');
  await page.getByTestId('orderflow-ratio').fill('2');
  await page.getByTestId('orderflow-min-volume').fill('0');
  await page.getByTestId('orderflow-stacked').fill('2');
  await expect(chart).toHaveAttribute('data-text', 'yes');
  await expect(chart).toHaveAttribute('data-bars', '15');

  // DOM ladder: the book at the end of the tape, bids under asks, icebergs and absorption marked.
  const ladder = page.getByTestId('dom-ladder');
  await expect(ladder).toBeVisible();
  const bid = Number(await ladder.getAttribute('data-best-bid'));
  const ask = Number(await ladder.getAttribute('data-best-ask'));
  expect(bid).toBeGreaterThan(96_990);
  expect(ask).toBeGreaterThan(bid);
  expect(ask).toBeLessThan(97_020);
  expect(Number(await ladder.getAttribute('data-rows'))).toBeGreaterThan(10);

  // Scrub back to the first minute, then play the tape forward.
  const start = TAPE.trades.ts_ms[0] as number;
  await page.getByTestId('dom-slider').fill(String(start + 45_000));
  await expect(page.getByTestId('dom-time')).toHaveText(new Date(start + 45_000).toISOString().slice(11, 23));
  const before = await page.getByTestId('dom-time').textContent();
  await page.getByTestId('dom-play').click();
  await expect(page.getByTestId('dom-time')).not.toHaveText(before ?? '', { timeout: 5_000 });
  await page.getByTestId('dom-play').click();
  await page.getByTestId('dom-slider').fill(String(TAPE.trades.ts_ms.at(-1)));
  await page.screenshot({ path: `${SCREENSHOT_DIR}/orderflow-footprint.png` });
  await page.getByTestId('dom-panel').screenshot({ path: `${SCREENSHOT_DIR}/dom-ladder.png` });
});
