import { readFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

import { SCREENSHOT_DIR, market, swingDaily } from './fixtures.ts';
import { activeSymbol, pickLayout, setSync } from './shell.ts';

const IVV_SAMPLE = new URL('../../../packages/sdk-python/tests/market_payloads/IVV_holdings_sample.csv', import.meta.url);

async function load(page: Page, rows: unknown[], name: string) {
  await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('status')).toContainText(name);
}

async function importCsv(page: Page, testId: string, name: string, text: string) {
  // The button is enabled once the lake and its market tables are open.
  await expect(page.getByTestId(testId)).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId(testId).setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
}

const numberAttr = async (page: Page, selector: string, attr: string) => Number(await page.locator(selector).getAttribute(attr));

test('heatmaps of the lake, an S&P 500 holdings file and live crypto markets', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/');
  const rows = market();
  await load(page, rows, 'market.json');
  await page.getByTestId('panel-heatmap').click();
  const tiles = page.getByTestId('heatmap-tile');
  await expect(tiles).toHaveCount(4);
  await expect(page.getByTestId('heatmap-summary')).toContainText('change over 10.0h');
  // 600 minutes is shorter than a day: each change runs from the first open to the last close.
  for (const symbol of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'ESZ6']) {
    const own = rows.filter((r) => r.symbol === symbol);
    const expected = own[own.length - 1]!.close / own[0]!.open - 1;
    const venue = own[0]!.venue;
    const change = await numberAttr(page, `[data-testid="heatmap-tile"][data-symbol="${symbol}@${venue}"]`, 'data-change');
    expect(change).toBeCloseTo(expected, 12);
  }
  await expect(page.getByTestId('heatmap-group')).toHaveCount(2);
  await page.locator('[data-testid="heatmap-tile"][data-symbol="ETHUSDT@binance"]').click();
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'ETHUSDT@binance');

  // A raw iShares IVV holdings download: equities only, sized by index weight, grouped by sector.
  await importCsv(page, 'heatmap-import', 'IVV_holdings.csv', readFileSync(IVV_SAMPLE, 'utf8'));
  await expect(page.getByTestId('heatmap-import-note')).toHaveText('Imported 3 holdings from IVV_holdings.csv');
  await expect(page.getByTestId('heatmap')).toHaveAttribute('data-universe', 'sp500');
  await expect(tiles).toHaveCount(3);
  await expect(page.getByTestId('heatmap-group')).toHaveCount(2);
  await expect(page.getByTestId('heatmap-summary')).toContainText('as of 2026-12-08 00:00 UTC, sized by index weight');
  const nvda = await page.locator('[data-symbol="NVDA"]').boundingBox();
  const jpm = await page.locator('[data-symbol="JPM"]').boundingBox();
  expect((nvda!.width * nvda!.height) / (jpm!.width * jpm!.height)).toBeGreaterThan(3.5);

  // CoinGecko /coins/markets, answered here in its documented shape (the test runs offline).
  const coins = ['BTC', 'ETH', 'USDT', 'XRP', 'BNB', 'SOL', 'USDC', 'DOGE', 'ADA', 'TRX', 'LINK', 'AVAX', 'XLM', 'TON', 'SUI', 'DOT'];
  const payload = coins.map((symbol, i) => ({
    id: symbol.toLowerCase(),
    symbol: symbol.toLowerCase(),
    name: symbol,
    current_price: 1000 / (i + 1),
    market_cap: 2e12 / (i + 1) ** 1.6,
    total_volume: 1e10 / (i + 1),
    price_change_percentage_24h: Math.sin(i * 1.7) * 6,
    last_updated: '2026-12-10T05:00:00.000Z',
  }));
  await page.route('https://api.coingecko.com/api/v3/coins/markets?**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(payload) }),
  );
  await page.getByTestId('heatmap-refresh-crypto').click();
  await expect(page.getByTestId('heatmap')).toHaveAttribute('data-universe', 'crypto');
  await expect(tiles).toHaveCount(16);
  expect(await numberAttr(page, '[data-symbol="SOL"]', 'data-change')).toBeCloseTo((Math.sin(5 * 1.7) * 6) / 100, 12);
  await expect(page.locator('[data-symbol="ETH"]')).toHaveAttribute('data-chartable', 'true');
  await page.locator('[data-symbol="SOL"]').click();
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'SOLUSDT@binance');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/market-heatmap.png` });
});

test('seasonals matrix from the Rust core matches month-end returns', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.goto('/');
  const rows = swingDaily(1500);
  await load(page, rows, 'swing.json');
  await page.getByTestId('panel-seasonals').click();
  await expect(page.getByTestId('seasonals-matrix')).toBeVisible();
  // Month-end closes: a month's return is its last close over the previous month's last close.
  const monthEnd = new Map<string, number>();
  for (const r of rows) {
    const d = new Date(r.ts_open);
    monthEnd.set(`${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`, r.close);
  }
  const keys = [...monthEnd.keys()];
  const filled = page.locator('[data-testid="seasonals-cell"]:not([data-value=""])');
  await expect(filled).toHaveCount(keys.length - 1);
  for (const k of ['2021-2', '2022-7', '2024-12']) {
    const prev = keys[keys.indexOf(k) - 1]!;
    const [year, month] = k.split('-');
    const value = await numberAttr(page, `[data-testid="seasonals-cell"][data-year="${year}"][data-month="${month}"]`, 'data-value');
    expect(value).toBeCloseTo(monthEnd.get(k)! / monthEnd.get(prev)! - 1, 12);
  }
  await expect(page.getByTestId('seasonals-year')).toHaveCount(5);
  // Daily bars every calendar day: each weekday has about 1500 / 7 returns.
  const counts = await page.getByTestId('seasonals-weekday').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-count'))));
  expect(counts.reduce((a, b) => a + b, 0)).toBe(1499);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/seasonals.png` });
});

const FUNDAMENTALS = `symbol,cik,metric,fiscal_year,fiscal_period,period_end,value,unit,form,filed,source
SWING,0000000042,revenue,2023,FY,2023-12-31,8200000000,USD,10-K,2024-02-20,sec
SWING,0000000042,revenue,2024,FY,2024-12-31,9400000000,USD,10-K,2025-02-18,sec
SWING,0000000042,gross_profit,2024,FY,2024-12-31,4300000000,USD,10-K,2025-02-18,sec
SWING,0000000042,operating_income,2024,FY,2024-12-31,1900000000,USD,10-K,2025-02-18,sec
SWING,0000000042,net_income,2023,FY,2023-12-31,1200000000,USD,10-K,2024-02-20,sec
SWING,0000000042,net_income,2024,FY,2024-12-31,1500000000,USD,10-K,2025-02-18,sec
SWING,0000000042,equity,2024,FY,2024-12-31,7500000000,USD,10-K,2025-02-18,sec
SWING,0000000042,operating_cash_flow,2024,FY,2024-12-31,2100000000,USD,10-K,2025-02-18,sec
SWING,0000000042,capex,2024,FY,2024-12-31,600000000,USD,10-K,2025-02-18,sec
SWING,0000000042,eps_diluted,2024,FY,2024-12-31,3.00,USD/shares,10-K,2025-02-18,sec
SWING,0000000042,eps_diluted,2024,Q,2024-03-31,0.70,USD/shares,10-Q,2024-05-02,sec
SWING,0000000042,eps_diluted,2024,Q,2024-06-30,0.72,USD/shares,10-Q,2024-08-01,sec
SWING,0000000042,eps_diluted,2024,Q,2024-09-30,0.76,USD/shares,10-Q,2024-10-31,sec
SWING,0000000042,eps_diluted,2024,Q,2024-12-31,0.82,USD/shares,10-K,2025-02-18,sec
SWING,0000000042,revenue,2024,Q,2024-12-31,2500000000,USD,10-K,2025-02-18,sec
SWING,0000000042,shares_outstanding,2025,FY,2025-02-10,500000000,shares,10-K,2025-02-18,sec
`;

test('company fundamentals: statements, ratios and valuation at the chart price', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/');
  const rows = swingDaily(1500);
  await load(page, rows, 'swing.json');
  await page.getByTestId('panel-fundamentals').click();
  await importCsv(page, 'fundamentals-import', 'SWING_fundamentals.csv', FUNDAMENTALS);
  await expect(page.getByTestId('fundamentals-import-note')).toHaveText('Imported 16 fundamentals rows from SWING_fundamentals.csv');
  await expect(page.getByTestId('fundamentals-symbol')).toHaveValue('SWING');
  await expect(page.getByTestId('fundamentals-period')).toHaveText(['FY2024', 'FY2023']);
  await expect(page.locator('[data-metric="revenue"] td')).toHaveText(['9.4B', '8.2B']);
  await expect(page.locator('[data-metric="free_cash_flow"] td').first()).toHaveText('1.5B');
  await expect(page.locator('[data-metric="net_margin"] td').first()).toHaveText('16.0%');
  await expect(page.locator('[data-metric="return_on_equity"] td').first()).toHaveText('20.0%');
  const close = rows[rows.length - 1]!.close;
  await expect(page.getByTestId('fundamentals-pe')).toHaveText((close / 3.0).toFixed(1));
  await expect(page.getByTestId('fundamentals-market-cap')).toHaveText(`${((close * 5e8) / 1e9).toFixed(1)}B`);
  await page.getByTestId('fundamentals-period-Q').click();
  await expect(page.getByTestId('fundamentals-period')).toHaveCount(4);
  await page.getByTestId('fundamentals-period-FY').click();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/fundamentals.png` });

  // Bad files are refused with the reason, and nothing is written.
  await importCsv(page, 'fundamentals-import', 'bad.csv', 'symbol,metric\nX,revenue\n');
  await expect(page.getByTestId('fundamentals-import-note')).toContainText('columns match no market table');
});

const CALENDAR = `event_id,ts,country,name,importance,actual,forecast,previous,unit,source
cpi-2024-09,2024-10-10T12:30:00Z,US,CPI YoY,3,2.4,2.3,2.5,%,manual
nfp-2024-10,2024-11-01T12:30:00Z,US,Nonfarm payrolls (k),3,12,113,223,k,manual
fomc-2024-11,2024-11-07T19:00:00Z,US,FOMC rate decision,3,4.75,4.75,5.00,%,manual
ism-2024-11,2024-12-02T15:00:00Z,US,ISM manufacturing PMI,2,48.4,47.5,46.5,index,manual
ecb-2024-12,2024-12-12T14:15:00+01:00,EU,ECB deposit rate,3,3.00,3.00,3.25,%,manual
claims-2024-12,2024-12-19T13:30:00Z,US,Initial jobless claims (k),1,220,230,242,k,manual
cpi-2024-12,2025-01-15T13:30:00Z,US,CPI YoY,3,2.9,2.9,2.7,%,manual
boe-2025-02,2025-02-06T12:00:00Z,UK,BoE bank rate,3,4.50,4.50,4.75,%,manual
cpi-2026-12,2026-12-10T13:30:00Z,US,CPI YoY,3,,2.8,2.9,%,manual
`;

test('macro calendar lists releases and marks them on every chart', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/');
  await load(page, swingDaily(1500), 'swing.json');
  await pickLayout(page, '2h');
  await page.getByTestId('panel-calendar').click();
  await importCsv(page, 'calendar-import', 'calendar.csv', CALENDAR);
  await expect(page.getByTestId('calendar-import-note')).toHaveText('Imported 9 calendar rows from calendar.csv');
  await expect(page.getByTestId('calendar-event')).toHaveCount(9);
  // The +01:00 offset is honoured: 14:15 in Frankfurt is 13:15 UTC.
  await expect(page.locator('[data-id="ecb-2024-12"]')).toHaveAttribute('data-utc', '2024-12-12 13:15');
  await expect(page.locator('[data-id="ecb-2024-12"] td').first()).toHaveText('13:15');
  await expect(page.locator('[data-id="nfp-2024-10"] td').last()).toHaveText('-101.00');

  await page.getByTestId('calendar-show').click();
  await expect(page.getByTestId('calendar-show')).toHaveAttribute('aria-pressed', 'true');
  // The bars end on 2025-02-11: the 2026 release is outside them; the other eight land on both panes.
  const panes = page.getByTestId('chart-pane');
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '8');
  await expect(panes.nth(1)).toHaveAttribute('data-markers', '8');

  await page.getByTestId('calendar-importance').selectOption('3');
  await expect(page.getByTestId('calendar-event')).toHaveCount(7);
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '6');
  await page.getByTestId('calendar-country').selectOption('US');
  await expect(page.getByTestId('calendar-event')).toHaveCount(5);
  await expect(panes.nth(1)).toHaveAttribute('data-markers', '4');
  await page.getByTestId('calendar-importance').selectOption('1');
  await page.getByTestId('calendar-country').selectOption('');
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '8');
  // Zoom both panes (date range sync) into the last months, where the releases are.
  await setSync(page, 'dateRange', true);
  const box = (await page.getByTestId('chart-surface').nth(0).boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.5);
  for (let i = 0; i < 24; i += 1) await page.mouse.wheel(0, -600);
  await expect(page.getByTestId('chart-surface').nth(1)).toHaveAttribute(
    'data-range-from',
    (await page.getByTestId('chart-surface').nth(0).getAttribute('data-range-from')) ?? '',
  );
  await page.screenshot({ path: `${SCREENSHOT_DIR}/macro-calendar.png` });

  await page.getByTestId('calendar-show').click();
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '0');
});
