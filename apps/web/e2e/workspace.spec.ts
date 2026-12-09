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
