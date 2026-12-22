import { expect, test } from '@playwright/test';

import { SCREENSHOT_DIR, market } from './fixtures.ts';
import { setIndicators } from './shell.ts';

test('replays bars and ticks with paper orders, and steps back deterministically', async ({ page }) => {
  // It steps back and forth over every bar played, one click each: about 280 clicks on a busy machine.
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({
    name: 'market.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(market())),
  });
  await expect(page.getByTestId('status')).toHaveText('600 bars · BTCUSDT@binance 1m · market.json');
  await setIndicators(page, 'ema');
  await page.getByTestId('panel-replay').click();
  await page.getByTestId('replay-start-bar').fill('420');
  await page.getByTestId('replay-start').click();

  const pane = page.getByTestId('chart-pane');
  await expect(pane).toHaveAttribute('data-bars', '420');
  await expect(pane).toHaveAttribute('data-series', 'BTCUSDT@binance 1m replay');
  for (let i = 0; i < 3; i += 1) await page.getByTestId('replay-forward').click();
  await expect(pane).toHaveAttribute('data-bars', '423');
  await page.getByTestId('replay-back').click();
  await expect(pane).toHaveAttribute('data-bars', '422');
  await expect(page.getByTestId('replay-position')).toContainText('bar 2 of 180');

  // A market buy with a bracket fills on the next tick.
  const last = Number((await page.getByTestId('replay-position').textContent())?.match(/last ([\d,.]+)/)?.[1]?.replaceAll(',', ''));
  expect(last).toBeGreaterThan(0);
  await page.getByTestId('replay-qty').fill('0.5');
  await page.getByTestId('replay-tp').fill(String(Math.round(last * 1.004)));
  await page.getByTestId('replay-sl').fill(String(Math.round(last * 0.996)));
  await page.getByTestId('replay-buy').click();
  await expect(page.getByTestId('replay-order')).toHaveCount(1);
  await expect(page.getByTestId('replay-order').first()).toHaveAttribute('data-state', 'working');
  await page.getByTestId('replay-forward').click();
  await expect(page.getByTestId('replay-order').first()).toHaveAttribute('data-state', 'filled');
  await expect(page.getByTestId('replay-fill')).toHaveCount(1);
  await expect(page.getByTestId('replay-net')).toHaveText('0.5000');
  await expect(pane).toHaveAttribute('data-markers', '1');
  await expect(pane).toHaveAttribute('data-price-lines', '3');

  // A resting sell limit far above the market, then a rejected order.
  await page.getByTestId('replay-order-type').selectOption('limit');
  await page.getByTestId('replay-price').fill(String(Math.round(last * 1.2)));
  await page.getByTestId('replay-tp').fill('');
  await page.getByTestId('replay-sl').fill('');
  await page.getByTestId('replay-sell').click();
  await expect(page.getByTestId('replay-order')).toHaveCount(2);
  await page.getByTestId('replay-price').fill('');
  await page.getByTestId('replay-sell').click();
  await expect(page.getByTestId('replay-error')).toHaveText('limit orders need a price');

  // Tick mode forms the next bar one price at a time.
  await page.getByTestId('replay-mode').selectOption('tick');
  await page.getByTestId('replay-forward').click();
  await expect(pane).toHaveAttribute('data-bars', '424');
  await page.getByTestId('replay-forward').click();
  await expect(pane).toHaveAttribute('data-bars', '424');
  await page.getByTestId('replay-mode').selectOption('bar');

  // Play at 100x until the bracket closes or the data ends, then pause.
  await page.getByTestId('replay-speed').selectOption('100');
  await page.getByTestId('replay-play').click();
  await expect.poll(async () => Number(await pane.getAttribute('data-bars')), { timeout: 10_000, intervals: [50] }).toBeGreaterThan(450);
  await page.getByTestId('replay-play').click();
  const played = Number(await pane.getAttribute('data-bars'));
  await page.waitForTimeout(300);
  expect(Number(await pane.getAttribute('data-bars'))).toBe(played);
  await expect(page.getByTestId('replay-fill').first()).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/bar-replay.png` });

  // Stepping back before the orders were placed removes them; forward again replays the same.
  const fillsBefore = await page.getByTestId('replay-fill').allTextContents();
  await page.getByTestId('replay-mode').selectOption('bar');
  while (Number(await pane.getAttribute('data-bars')) > 422) await page.getByTestId('replay-back').click();
  await expect(page.getByTestId('replay-order')).toHaveCount(1);
  await expect(page.getByTestId('replay-fill')).toHaveCount(0);
  while (Number(await pane.getAttribute('data-bars')) < played) await page.getByTestId('replay-forward').click();
  const fillsAfter = await page.getByTestId('replay-fill').allTextContents();
  expect(fillsAfter).toEqual(fillsBefore.slice(0, fillsAfter.length));

  await page.getByTestId('replay-stop').click();
  await expect(pane).toHaveAttribute('data-bars', '600');
  await expect(pane).toHaveAttribute('data-series', 'BTCUSDT@binance 1m');
});
