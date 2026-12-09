import { expect, test } from '@playwright/test';

import { bars } from './fixtures.ts';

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
