import { readFile } from 'node:fs/promises';

import { expect, test, type Page } from '@playwright/test';

import { COINS, coinChange, installFeeds, MEMBERS } from './feeds.ts';
import { market, SCREENSHOT_DIR, walk } from './fixtures.ts';
import { activeSymbol, openPage } from './shell.ts';

const IVV_SAMPLE = new URL('../../../packages/sdk-python/tests/market_payloads/IVV_holdings_sample.csv', import.meta.url);

async function load(page: Page, rows: unknown[], name: string) {
  await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('status')).toContainText(name);
}

async function pick(page: Page, menu: string, option: string) {
  await page.getByTestId(menu).click();
  await page.getByTestId(`${menu}-${option}`).click();
}

const row = (page: Page, symbol: string) => page.locator(`[data-testid="heatmap-row"][data-symbol="${symbol}"]`);
const changeIn = async (page: Page, symbol: string) => Number(await row(page, symbol).getAttribute('data-change'));

test('the stock heatmap colors every member of an index, by live prices and by closing prices', async ({ page }) => {
  // The lake opens twice here.
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const feeds = await installFeeds(page);
  await page.goto('/');
  await load(page, walk({ symbol: 'NVDA', venue: 'nasdaq', assetClass: 'EQUITY', count: 400, price: 178, seed: 5 }), 'nvda.json');
  await expect(page.getByTestId('lake-activity')).toHaveText('Saved 400 bars from nvda.json', { timeout: 60_000 });
  await openPage(page, 'heatmap');
  const map = page.getByTestId('heatmap');
  // All members but the one whose shares were split between the two sessions.
  await expect(page.getByTestId('heatmap-page')).toHaveAttribute('data-tiles', String(MEMBERS.length - 1));
  await expect(page.getByTestId('heatmap-breadth')).toHaveText(/11 up\s*10 down\s*average/);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/heatmap-stocks.png` });

  // The pointer shows a card; the top left tile is the heaviest member.
  const box = (await map.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 120);
  const card = page.getByTestId('heatmap-card');
  await expect(card).toHaveAttribute('data-symbol', 'NVDA');
  await expect(card).toContainText('181.80');
  await expect(card).toContainText('+2.40%');
  await page.mouse.click(box.x + 60, box.y + 120);
  await expect(card).toHaveAttribute('data-pinned', 'true');
  await expect(card).toContainText('Share of the index');

  // A member without a live price shows its last session, found through the search box.
  await page.getByTestId('heatmap-find').fill('advanced');
  await expect(page.getByTestId('heatmap-found').first()).toHaveAttribute('data-symbol', 'AMD');
  await page.getByTestId('heatmap-find').press('Enter');
  await expect(map).toHaveAttribute('data-picked', 'AMD');
  await expect(card).toContainText('+5.00%');
  await expect(card).toContainText('Closing prices of Dec 21');
  await expect(card).toContainText('No free source has bars of AMD');

  // The keyboard: Escape shows the whole map again, arrows walk over it.
  await map.press('Escape');
  await expect(map).toHaveAttribute('data-zoom', '1.00');
  await map.press('ArrowRight');
  await expect(map).toHaveAttribute('data-picked', 'NVDA');
  await map.press('+');
  await expect(map).toHaveAttribute('data-zoom', '1.60');
  await page.getByTestId('heatmap-zoom-whole').click();
  await expect(map).toHaveAttribute('data-zoom', '1.00');
  await page.mouse.move(box.x + 300, box.y + 300);
  await page.mouse.wheel(0, -400);
  await expect.poll(async () => Number(await map.getAttribute('data-zoom'))).toBeGreaterThan(1.5);
  await page.getByTestId('heatmap-zoom-whole').click();
  await expect(map).toHaveAttribute('data-zoom', '1.00');

  // A sector opens from its name.
  await page.mouse.click(box.x + 30, box.y + 10);
  await expect(page.getByTestId('heatmap-page')).toHaveAttribute('data-tiles', '6');
  await page.getByTestId('heatmap-back').click();
  await expect(page.getByTestId('heatmap-page')).toHaveAttribute('data-tiles', '21');

  // Members without any price can be shown, in grey.
  await page.getByTestId('heatmap-about').click();
  await expect(page.getByRole('dialog')).toContainText('1 symbol (under 1% by size) has no free price');
  await page.keyboard.press('Escape');
  await page.getByTestId('heatmap-settings').click();
  await page.getByTestId('heatmap-unpriced').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('heatmap-page')).toHaveAttribute('data-tiles', '22');

  // The same figures as a table.
  await page.getByTestId('heatmap-mode-table').click();
  await expect(page.getByTestId('heatmap-row')).toHaveCount(22);
  await expect(page.getByTestId('heatmap-row').first()).toHaveAttribute('data-symbol', 'NVDA');
  for (const m of MEMBERS) {
    if (m.symbol === 'SPLT') await expect(row(page, m.symbol)).toHaveAttribute('data-change', '');
    else expect(await changeIn(page, m.symbol), m.symbol).toBeCloseTo(m.live === undefined ? m.close / m.before - 1 : m.live / 100, 9);
  }
  await expect(row(page, 'BRK B')).toHaveAttribute('data-group', 'Financials');
  await pick(page, 'heatmap-color', '7d');
  expect(await changeIn(page, 'NVDA')).toBeCloseTo(0.048, 9);

  // What was set and fetched is there after a reload, without asking the sources again.
  const asked = feeds.asked.length;
  await page.reload();
  await expect(page.getByTestId('heatmap-row')).toHaveCount(22);
  expect(await changeIn(page, 'NVDA')).toBeCloseTo(0.048, 9);
  expect(feeds.asked).toHaveLength(asked);
  // Out of reach, the sources leave the last figures on the map and say so.
  feeds.down = true;
  await page.getByTestId('heatmap-refresh').click();
  await expect(page.getByTestId('heatmap-error')).toContainText('could not be reached');
  await expect(page.getByTestId('heatmap-row')).toHaveCount(22);

  // A share with saved bars opens on the chart, and its name is known there.
  await expect(row(page, 'NVDA')).toHaveAttribute('data-chartable', 'true', { timeout: 30_000 });
  await row(page, 'NVDA').click();
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'NVDA@nasdaq');
  await expect(page.getByTestId('heatmap-page')).toHaveCount(0);
  await expect(page.locator('[data-testid="page-tab"][data-page="heatmap"]')).toHaveCount(1);
});

test('crypto and ETF heatmaps, their filters and the picture', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await installFeeds(page);
  await page.goto('/');
  await load(page, market(), 'market.json');
  await openPage(page, 'heatmap');
  const shown = page.getByTestId('heatmap-page');
  await pick(page, 'heatmap-kind', 'crypto');
  await expect(shown).toHaveAttribute('data-universe', 'coins');
  // Two of the coins are dollars.
  await expect(shown).toHaveAttribute('data-tiles', String(COINS.length - 2));
  await page.screenshot({ path: `${SCREENSHOT_DIR}/heatmap-crypto.png` });
  await page.getByTestId('heatmap-settings').click();
  await page.getByTestId('heatmap-pegged').click();
  await expect(shown).toHaveAttribute('data-tiles', String(COINS.length));
  await page.getByTestId('heatmap-bitcoin').click();
  await expect(shown).toHaveAttribute('data-tiles', String(COINS.length - 1));
  await page.getByTestId('heatmap-intensity-2').click();
  await page.keyboard.press('Escape');
  // Twice the intensity: the scale reads half of 1, 4 and 8 %.
  await expect(page.getByTestId('heatmap-step').last()).toHaveText('4%');
  await page.getByTestId('heatmap-step').last().click();
  await expect(page.getByTestId('heatmap-step').last()).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('heatmap-snapshot').click();
  const download = page.waitForEvent('download');
  await page.getByTestId('heatmap-snapshot-file').click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^coins-heatmap-.*\.png$/);
  const png = await readFile(await file.path());
  // At twice the size it has on screen.
  expect([png.toString('latin1', 1, 4), png.readUInt32BE(16) > 2_000]).toEqual(['PNG', true]);

  await page.getByTestId('heatmap-mode-table').click();
  expect(await changeIn(page, 'sol')).toBeCloseTo(coinChange(COINS.indexOf('SOL')) / 100, 12);
  await expect(row(page, 'dot')).toHaveAttribute('data-chartable', 'false');
  await row(page, 'sol').click();
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'SOLUSDT@binance');

  // Back through its tab, with everything as it was left.
  await page.locator('[data-testid="page-tab"][data-page="heatmap"]').click();
  await expect(page.getByTestId('heatmap-row')).toHaveCount(COINS.length - 1);
  await pick(page, 'heatmap-kind', 'etfs');
  await expect(shown).toHaveAttribute('data-tiles', '8');
  const groups = await page.getByTestId('heatmap-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-group')));
  expect(groups).toEqual(['US stocks', 'US stocks', 'Bonds', 'Commodities', 'Crypto', 'Leveraged and inverse', 'International stocks', 'Sector and theme']);
  await pick(page, 'heatmap-group', 'issuer');
  await expect(row(page, 'fund-3')).toHaveAttribute('data-group', 'State Street');
});

test('own symbols, and an index from a holdings file when iShares cannot be asked', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const feeds = await installFeeds(page);
  feeds.down = true;
  await page.goto('/');
  const rows = market();
  await load(page, rows, 'market.json');
  await page.getByTestId('panel-heatmap').click();
  // Nothing was ever fetched here: the page says what went wrong and what to do.
  await expect(page.getByTestId('heatmap-empty')).toContainText('iShares: could not be reached');
  await expect(page.getByTestId('heatmap-empty')).toContainText('import them here');

  await pick(page, 'heatmap-kind', 'mine');
  await page.getByTestId('heatmap-mode-table').click();
  await expect(page.getByTestId('heatmap-row')).toHaveCount(4);
  // 600 minutes is shorter than a day: each change runs from the first open to the last close.
  for (const symbol of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'ESZ6']) {
    const own = rows.filter((r) => r.symbol === symbol);
    expect(await changeIn(page, `${symbol}@${own[0]!.venue}`)).toBeCloseTo(own.at(-1)!.close / own[0]!.open - 1, 12);
  }
  await expect(row(page, 'ESZ6@cme')).toHaveAttribute('data-group', 'Futures');

  // A holdings file downloaded from iShares: shares only, by sector, sized by their weight.
  await page.getByTestId('heatmap-settings').click();
  await expect(page.getByTestId('heatmap-import')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('heatmap-import').setInputFiles({ name: 'IVV_holdings.csv', mimeType: 'text/csv', buffer: await readFile(IVV_SAMPLE) });
  await expect(page.getByTestId('heatmap-import-note')).toHaveText('Imported 3 holdings from IVV_holdings.csv');
  await expect(page.getByTestId('heatmap-page')).toHaveAttribute('data-universe', 'stored:sp500');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('heatmap-row')).toHaveCount(3);
  await expect(row(page, 'JPM')).toHaveAttribute('data-group', 'Financials');

  // Its members make the S&P 500 map work once CoinGecko answers.
  feeds.down = false;
  await pick(page, 'heatmap-kind', 'stocks');
  await expect(row(page, 'NVDA')).toHaveAttribute('data-change', '0.024');
});
