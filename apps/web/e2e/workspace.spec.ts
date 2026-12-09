import { expect, test } from '@playwright/test';

function bars(count: number, startMs = Date.UTC(2026, 0, 2, 14, 30)) {
  let price = 100;
  return Array.from({ length: count }, (_, i) => {
    const open = price;
    const close = open + Math.sin(i / 5) * 0.8;
    price = close;
    return {
      symbol: 'ESZ6',
      venue: 'cme',
      asset_class: 'FUTURES',
      timeframe: '1m',
      ts_open: startMs + i * 60_000,
      open,
      high: Math.max(open, close) + 0.25,
      low: Math.min(open, close) - 0.25,
      close,
      volume: 100 + i,
      quote_volume: (100 + i) * close,
      trades_count: 10 + i,
    };
  });
}

test('starts empty', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('status')).toHaveText('No data loaded');
});

test('charts a validated bar export and reports rejected rows', async ({ page }) => {
  const rows: unknown[] = bars(120);
  rows.push({ ...bars(1, Date.UTC(2026, 0, 3))[0], high: 0 });
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({
    name: 'esz6.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(rows)),
  });
  await expect(page.getByTestId('status')).toHaveText('120 bars · ESZ6@cme 1m · esz6.json');
  await expect(page.getByTestId('rejected')).toHaveText('1 rejected');
  await expect(page.getByTestId('rejected')).toHaveAttribute('title', /HIGH_BELOW_BODY at high/);
  const canvases = page.getByTestId('chart-pane').locator('canvas');
  await expect(canvases.first()).toBeVisible();
  expect(await canvases.count()).toBeGreaterThan(0);
});

test('draws Rust/WASM indicators over price and in their own pane', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('indicator-select')).toBeEnabled();
  const options = await page.getByTestId('indicator-select').locator('option').count();
  expect(options).toBeGreaterThan(59);
  await page.getByTestId('file-input').setInputFiles({
    name: 'esz6.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(bars(200))),
  });
  await expect(page.getByTestId('status')).toHaveText('200 bars · ESZ6@cme 1m · esz6.json');

  await page.getByTestId('indicator-select').selectOption('bbands');
  await expect(page.getByTestId('indicator-status')).toHaveText('Bollinger Bands: upper, middle, lower');
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-indicator-lines', '3');
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-panes', '1');

  await page.getByTestId('indicator-select').selectOption('rsi');
  await expect(page.getByTestId('indicator-status')).toHaveText('Relative Strength Index: value');
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-panes', '2');

  await page.getByTestId('indicator-select').selectOption('ichimoku');
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-indicator-lines', '5');
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-panes', '1');
  await expect(page.getByTestId('indicator-error')).toHaveCount(0);
});
